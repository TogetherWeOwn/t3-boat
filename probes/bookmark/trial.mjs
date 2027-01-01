import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare, Response } from "miniflare";
import { bookmarkTunnel, chromium, until } from "./browser.mjs";

const s = JSON.parse(readFileSync(process.argv[2], "utf8"));
const publicUrl = new URL(s.publicOrigin);
const token = byte => Buffer.alloc(32, byte).toString("base64url");
const bindings = {
  PUBLIC_ORIGIN: s.publicOrigin, BOAT_ORIGIN: s.boatOrigin, BOAT_MACHINE_ID: "sandbox_fixture",
  BOAT_MACHINE_SIZE: "small", BOAT_API_KEY: "synthetic-boat-api-key",
  BOAT_PORT_AUTH: "synthetic-private-port-cookie", OWNER_KEY: token(1),
  OPERATOR_KEY: token(2), SESSION_KEY: token(3), RUNTIME_TOKEN: token(4),
};
const children = new Set();
const stockArgs = ["serve", "--mode", "web", "--host", "127.0.0.1", "--port", "3773", "--no-browser"];
const descriptorPath = "/.well-known/t3/environment";
const sessionPath = "/api/auth/session";
const iso = offset => new Date(Date.now() + offset).toISOString();
let mf, tunnel;

function start(file, args, options) {
  const child = spawn(file, args, { stdio: "ignore", ...options });
  children.add(child);
  child.on("error", () => children.delete(child));
  child.on("exit", () => children.delete(child));
  return child;
}

async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 8000).unref();
  try { await done; } finally { clearTimeout(timer); }
}

async function teardown() {
  await Promise.all([...children].map(stop));
  await tunnel?.close();
  await mf?.dispose();
}

function cli(file, args, label) {
  try {
    return execFileSync(file, args, {
      env: s.stockEnv, cwd: s.project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: 45_000,
    }).trim();
  } catch {
    throw new Error(label + " failed");
  }
}

function controlPlane() {
  const sandboxPath = "/api/v1/sandboxes/" + bindings.BOAT_MACHINE_ID;
  const machine = {
    id: bindings.BOAT_MACHINE_ID, team: null, access: "owner", subdomain: "synthetic",
    type: "small", billingMultiplier: 0.5, state: "archived", archiveAfter: null,
    stoppedAt: iso(-60_000), snapshotAvailable: true,
  };
  const boatCalls = [], portCalls = [];
  const resume = "POST " + sandboxPath + "/resume";
  const failures = [];
  const relay = { ready: false };
  return {
    machine, boatCalls, portCalls, failures, resume, relay,
    async fetch(request) {
      try {
        const url = new URL(request.url);
        const call = request.method + " " + url.pathname;
        if (url.origin === "http://fixture.invalid") {
          portCalls.push(call);
          if (!relay.ready && call === "GET /_t3/ready") return new Response("Bad Gateway", { status: 502 });
          return new Response(null, { status: 204 });
        }
        boatCalls.push(call);
        assert.equal(url.origin, "https://boat.dev");
        assert.equal(request.headers.get("authorization"), "Bearer " + bindings.BOAT_API_KEY);
        assert.equal(request.headers.get("cookie"), null);
        if (call === "GET " + sandboxPath) return Response.json({ ok: true, sandbox: machine });
        if (call === "GET /api/v1/limits") return Response.json({
          ok: true, canStart: true, activeSandboxes: 0, maxActiveSandboxes: 1,
          keepGoing: { enabled: false }, nextStartDollars: 0,
          planIncluded: { vmHoursRemaining: 3, periodEnd: iso(7_200_000) },
          starts: { minute: { remaining: 3 }, hour: { remaining: 5 }, day: { remaining: 20 } },
        });
        if (call === resume) {
          assert.deepEqual(await request.json(), { ttlSeconds: 900 });
          // Acknowledge the write while readback still reports the archived generation.
          return new Response(null, { status: 202 });
        }
        throw new Error("unexpected Boat call " + call);
      } catch (error) {
        failures.push(error.message);
        return new Response(null, { status: 500 });
      }
    },
  };
}

function browserFetch(tab, path, init) {
  return tab.evaluate(`(async () => {
    const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify(init ?? {})});
    return { status: r.status, retry: r.headers.get("retry-after"), json: await r.json() };
  })()`);
}

function documentSeen(tab, path, status) {
  return tab.network.some(event => event.method === "Network.responseReceived" &&
    event.type === "Document" && event.response.status === status &&
    new URL(event.response.url).pathname === path);
}

function liveRpc(tab, skip = new Set()) {
  const networks = tab.network;
  return networks.find(event => {
    if (event.method !== "Network.webSocketHandshakeResponseReceived" || event.response.status !== 101 ||
        skip.has(event.requestId)) return false;
    const id = event.requestId;
    if (!networks.some(record => record.requestId === id && record.method === "Network.webSocketCreated" &&
        new URL(record.url).pathname === "/ws" && new URL(record.url).searchParams.has("orchestrationProtocol"))) {
      return false;
    }
    const messages = direction => networks.filter(record => record.requestId === id &&
      record.method === "Network.webSocketFrame" + direction && record.response.opcode === 1)
      .flatMap(record => JSON.parse(record.response.payloadData));
    const requests = new Set(messages("Sent").filter(message => message._tag === "Request")
      .map(message => message.id));
    return messages("Received").some(message => requests.has(message.requestId) &&
      (message._tag === "Chunk" || message._tag === "Exit" && message.exit._tag === "Success"));
  })?.requestId;
}

async function trial() {
  const config = join(process.cwd(), "runtime.json");
  writeFileSync(config, JSON.stringify({
    publicOrigin: s.publicOrigin, boatOrigin: s.boatOrigin, runtimeToken: bindings.RUNTIME_TOKEN,
  }));
  const original = start(s.stock, stockArgs, { env: s.stockEnv, cwd: s.project });
  const environmentId = cli(s.runtime, ["discover", config], "discover stock identity");
  writeFileSync("environment-id", environmentId + "\n");
  cli(s.stock, ["project", "add", s.project], "add synthetic project");
  const pairing = JSON.parse(cli(s.stock, [
    "auth", "pairing", "create", "--ttl", "5m", "--base-url", s.publicOrigin, "--json",
  ], "mint disposable stock pairing link"));
  const pairUrl = new URL(pairing.pairUrl);
  assert.ok(pairUrl.origin === s.publicOrigin && pairUrl.pathname === "/pair" &&
    pairUrl.hash.startsWith("#token="), "invalid stock pairing link shape");
  pairUrl.search = "?bookmark=a%2Fb+%26";
  const deepLink = s.publicOrigin + "/settings/general?bookmark=second#bookmark-note";
  await stop(original);

  const boat = controlPlane();
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=" + publicUrl.hostname, "-addext", "subjectAltName=DNS:" + publicUrl.hostname,
    "-keyout", "bookmark.key", "-out", "bookmark.crt",
  ], { stdio: "ignore" });
  const date = /^compatibility_date = "([^"]+)"/m.exec(readFileSync(join(s.edge, "wrangler.toml"), "utf8"))[1];
  mf = new Miniflare({
    cf: false, host: "127.0.0.1", port: 0, https: true, httpsKeyPath: "bookmark.key",
    httpsCertPath: "bookmark.crt", durableObjectsPersist: "durable-objects",
    workers: [
      {
        name: "edge", modules: true, scriptPath: join(s.edge, "src/worker.js"),
        modulesRoot: s.edge, modulesRules: [{ type: "ESModule", include: ["src/*.js"] }],
        compatibilityDate: date, outboundService: "boat",
        bindings: { ...bindings, ENVIRONMENT_ID: environmentId },
        durableObjects: { INSTALLATION: { className: "Installation", useSQLite: true } },
      },
      {
        name: "boat", modules: true, scriptPath: new URL("./boat.mjs", import.meta.url).pathname,
        compatibilityDate: date, bindings, outboundService: () => new Response(null, { status: 502 }),
        serviceBindings: { CONTROL: boat.fetch, RUNTIME: {
          external: { address: `127.0.0.1:${s.port}`, http: {} },
        } },
      },
    ],
  });
  tunnel = await bookmarkTunnel(publicUrl, await mf.ready);
  const tab = await chromium(s, tunnel, "bookmark.crt", start);
  const [owner, second] = await Promise.all([tab(), tab()]);

  await owner.go(pairUrl.href);
  await until("anonymous owner login form", () => owner.evaluate("Boolean(document.querySelector('#key'))"));
  assert.ok(await owner.evaluate("location.href") === pairUrl.href, "pair link changed at anonymous login");
  const anonymous = await mf.dispatchFetch(s.publicOrigin + sessionPath);
  assert.equal(anonymous.status, 401);
  await anonymous.body.cancel();
  assert.deepEqual([boat.boatCalls.length, boat.portCalls.length], [0, 0]);
  console.log("PASS anonymous document and API caused zero Boat and private-port requests");

  const signIn = key => owner.evaluate(`(() => {
    document.querySelector('#key').value = ${JSON.stringify(key)};
    document.querySelector('form').requestSubmit();
  })()`);
  await signIn(token(9));
  await until("wrong owner key rejection", () => documentSeen(owner, "/_t3/login", 401));
  await until("wrong-key form rendered", () => owner.evaluate("Boolean(document.querySelector('[role=alert]'))"));
  assert.ok(await owner.evaluate("location.hash") === pairUrl.hash, "wrong-key retry lost the fragment");
  assert.equal(boat.boatCalls.length, 0);
  await signIn(bindings.OWNER_KEY);
  await until("first resume", () => boat.boatCalls.includes(boat.resume));
  await second.go(deepLink);
  await until("both visits waiting", () =>
    documentSeen(owner, "/pair", 503) && documentSeen(second, "/settings/general", 503));
  assert.ok(await owner.evaluate("location.href") === pairUrl.href, "login redirect lost path, query or fragment");
  assert.ok(await second.evaluate("location.href") === deepLink, "waiting page changed the deep link");
  assert.equal(boat.boatCalls.filter(call => call === boat.resume).length, 1);
  assert.deepEqual(boat.portCalls, []);
  console.log("PASS owner sign-in and two waiting visits preserved both URLs and issued one resume");

  Object.assign(boat.machine, { state: "running", archiveAfter: iso(900_000) });
  await until("private ingress 502", () => boat.portCalls.includes("GET /_t3/ready"));
  assert.ok(boat.portCalls.every(call => call === "GET /_t3/ready"));
  console.log("PASS automatic document retry reached delayed private ingress (502)");

  start(s.stock, stockArgs, { env: s.stockEnv, cwd: s.project });
  start(s.runtime, ["serve", config, "environment-id"], { env: s.stockEnv });
  await until("real private runtime readiness", async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${s.port}/_t3/ready`, {
        headers: { "x-t3-boat-runtime": bindings.RUNTIME_TOKEN },
        signal: AbortSignal.timeout(2000),
      });
      return response.ok && (await response.json()).environmentId === environmentId;
    } catch { return false; }
  });
  boat.relay.ready = true;

  await until("stock browser pairing HTTP response", () => owner.network.some(event =>
    event.method === "Network.responseReceived" && event.response.status === 200 &&
    new URL(event.response.url).pathname === "/api/auth/browser-session"));
  await until("stock project in the browser", () =>
    owner.evaluate("document.body?.innerText.includes('bookmark-fixture')"));
  await until("second visit reaches stock", () => documentSeen(second, "/settings/general", 200));
  const cookies = await owner.cookies(s.publicOrigin);
  for (const predicate of [c => c.name === "__Host-t3-boat", c => c.name !== "__Host-t3-boat"]) {
    assert.ok(cookies.some(c => predicate(c) && c.secure && c.httpOnly && c.path === "/"),
      "expected separate secure HTTP-only gateway and stock cookies");
  }
  const native = await browserFetch(owner, sessionPath);
  assert.equal(native.status, 200);
  assert.equal(native.json.authenticated, true);
  const descriptor = await browserFetch(owner, descriptorPath);
  assert.equal(descriptor.status, 200);
  assert.equal(descriptor.json.environmentId, environmentId);
  assert.equal(descriptor.json.serverVersion, "0.1.18");
  assert.ok(boat.portCalls.includes("GET /_t3/ready"), "Worker did not check runtime readiness");
  assert.ok(await owner.evaluate("!location.hash"), "stock did not remove the consumed fragment");
  console.log("PASS Chromium paired natively and loaded the project, T3 session and pinned descriptor");

  const firstSocket = await until("bidirectional stock WebSocket", () => liveRpc(owner));
  const previous = new Set(owner.network.filter(event => event.method === "Network.webSocketCreated")
    .map(event => event.requestId));
  const documentCount = () => owner.network.filter(event => event.type === "Document").length;
  const documentsBeforeDrop = documentCount();
  tunnel.drop();
  await until("original WebSocket closed", () => owner.network.some(event =>
    event.method === "Network.webSocketClosed" && event.requestId === firstSocket));
  await until("bidirectional stock WebSocket reconnect", () => liveRpc(owner, previous));
  assert.equal(documentCount(), documentsBeforeDrop, "stock reloaded the page during reconnect");
  console.log("PASS stock WebSocket returned RPC replies before and after a drop without a page reload");

  await second.go(deepLink);
  await until("authenticated deep link", () => second.evaluate(
    "location.pathname === '/settings/general' && Boolean(document.querySelector('[aria-label=Language]'))",
  ));
  assert.ok(await second.evaluate("location.href") === deepLink, "stock settings deep link changed");
  const stale = await browserFetch(second, "/api/auth/browser-session", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential: pairing.credential }),
  });
  assert.equal(stale.status, 401, "stock accepted a spent one-time pairing token");
  assert.equal((await browserFetch(owner, sessionPath)).json.authenticated, true);
  boat.machine.archiveAfter = iso(-1000);
  const expired = await until("lease expiry beyond the readiness cache", async () => {
    const response = await browserFetch(owner, sessionPath);
    return response.status !== 200 && response;
  }, 10_000);
  assert.deepEqual([expired.status, expired.retry], [503, "5"]);
  await second.reload();
  await until("expired lease document", () =>
    second.evaluate("document.body?.innerText.includes('The Boat lease has expired.')"));
  assert.ok(await second.evaluate("location.href") === deepLink, "expired lease changed the deep link");
  assert.deepEqual(boat.boatCalls.filter(call => !call.startsWith("GET ")), [boat.resume]);
  assert.deepEqual(boat.failures, []);
  console.log("PASS deep link, spent pairing rejection and expired lease without another Boat write");
}

process.once("SIGTERM", () => { void teardown().finally(() => process.exit(1)); });
try {
  await trial();
} catch (error) {
  console.error("FAIL bookmark trial:", error);
  process.exitCode = 1;
} finally {
  await teardown();
}
