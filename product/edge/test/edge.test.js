import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, Response } from "miniflare";
import { config, newSession } from "../src/protocol.js";
import { Installation } from "../src/lifecycle.js";

const token = byte => Buffer.alloc(32, byte).toString("base64url");
const bindings = {
  PUBLIC_ORIGIN: "https://t3.example.test",
  BOAT_ORIGIN: "https://synthetic-8787.on.boat.dev",
  BOAT_MACHINE_ID: "sandbox_fixture",
  BOAT_MACHINE_SIZE: "small",
  ENVIRONMENT_ID: "environment_fixture",
  BOAT_API_KEY: "synthetic-boat-api-key",
  BOAT_PORT_AUTH: "synthetic-private-port-cookie",
  OWNER_KEY: token(1),
  OPERATOR_KEY: token(2),
  SESSION_KEY: token(3),
  RUNTIME_TOKEN: token(4),
};
const doc = { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const fixture = fileURLToPath(new URL("./fixtures/upstream.js", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));
const sandbox = "/api/v1/sandboxes/" + bindings.BOAT_MACHINE_ID;
const iso = delta => new Date(Date.now() + delta).toISOString();
const limits = () => ({
  ok: true, canStart: true, activeSandboxes: 0, maxActiveSandboxes: 1, keepGoing: { enabled: false },
  planIncluded: { vmHoursRemaining: 3, periodEnd: iso(7_200_000) }, nextStartDollars: 0,
  starts: { minute: { remaining: 3 }, hour: { remaining: 5 }, day: { remaining: 20 } },
});

async function harness(t) {
  const persist = await mkdtemp(join(tmpdir(), "t3-edge-test-"));
  const machine = {
    id: bindings.BOAT_MACHINE_ID, team: null, access: "owner", subdomain: "synthetic",
    type: "small", billingMultiplier: 0.5, state: "archived", archiveAfter: null,
    stoppedAt: iso(-60_000), snapshotAvailable: true,
  };
  const readiness = { ok: true, environmentId: bindings.ENVIRONMENT_ID, version: "0.1.18" };
  const trace = [];
  const h = {
    machine, readiness, trace, limits: limits(), readyStatus: 200,
    resume: () => ({ status: 202 }),
    extend: () => {
      machine.archiveAfter = iso(900_000);
      return { status: 200 };
    },
    running(ttl = 900_000) {
      machine.state = "running";
      machine.archiveAfter = iso(ttl);
    },
  };
  const simulate = async request => {
    if (new URL(request.url).pathname === "/finish-stream") {
      await h.releaseStream.promise;
      return new Response();
    }
    const record = await request.json();
    const url = new URL(record.url);
    trace.push(record);
    let reply;
    if (url.origin === "https://boat.dev") {
      assert.equal(record.headers.authorization, "Bearer " + bindings.BOAT_API_KEY);
      assert.equal(record.headers.cookie, undefined);
      if (url.pathname === "/api/v1/limits" && record.method === "GET") {
        if (h.delayLimits) await h.delayLimits.promise;
        reply = { json: h.limits };
      }
      if (url.pathname === sandbox && record.method === "GET") {
        if (h.delayMachine) await h.delayMachine.promise;
        reply = { json: { ok: true, sandbox: machine } };
      }
      if (url.pathname === sandbox + "/resume" && record.method === "POST") {
        assert.deepEqual(JSON.parse(record.body), { ttlSeconds: 900 });
        reply = await h.resume();
      }
      if (url.pathname === sandbox && record.method === "PATCH") {
        assert.deepEqual(JSON.parse(record.body), { ttlSeconds: 900, extendOnly: true });
        reply = await h.extend();
      }
    } else {
      assert.equal(url.origin, bindings.BOAT_ORIGIN);
      if (url.pathname === "/_t3/ready") {
        assert.equal(record.method, "GET");
        assert.equal(record.headers.cookie, "_port_auth=" + bindings.BOAT_PORT_AUTH);
        assert.equal(record.headers["x-t3-boat-runtime"], bindings.RUNTIME_TOKEN);
        assert.equal(record.headers.origin, undefined);
        assert.equal(record.headers.authorization, undefined);
        reply = { status: h.readyStatus, json: readiness };
      } else {
        reply = h.app?.(record) ?? { body: "app " + url.pathname + url.search };
      }
    }
    assert.ok(reply, `${record.method} ${record.url}`);
    return Response.json(reply);
  };
  let mf;
  h.restart = async (overrides = {}) => {
    if (mf) await mf.dispose();
    mf = new Miniflare({
      durableObjectsPersist: persist,
      workers: [
        {
          name: "edge", modules: [{ type: "ESModule", path: "test/fixtures/installation.js" },
            ...["worker", "lifecycle", "boat", "protocol", "pages", "proxy"].map(name =>
              ({ type: "ESModule", path: `src/${name}.js` }))],
          modulesRoot: root, compatibilityDate: "2026-01-07",
          bindings: { ...bindings, ...overrides }, outboundService: "upstream",
          durableObjects: { INSTALLATION: { className: "Installation", useSQLite: true } },
        },
        {
          name: "upstream", modules: [{ type: "ESModule", path: fixture }],
          compatibilityDate: "2026-01-07", serviceBindings: { SIMULATOR: simulate },
        },
      ],
    });
    await mf.ready;
  };
  t.after(async () => {
    await mf?.dispose();
    await rm(persist, { recursive: true, force: true });
  });
  await h.restart();
  h.request = async (path, init = {}) => {
    if (init.headers?.["sec-fetch-mode"] !== "navigate") {
      return mf.dispatchFetch(bindings.PUBLIC_ORIGIN + path, { redirect: "manual", ...init });
    }
    // Undici's fetch always emits its own Sec-Fetch-Mode. Send the browser headers over HTTP.
    const local = new URL(path, await mf.ready);
    return new Promise((resolve, reject) => {
      const request = httpRequest(local, {
        headers: { ...init.headers, "MF-Original-URL": bindings.PUBLIC_ORIGIN + path },
      }, response => {
        const headers = [];
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          headers.push(response.rawHeaders.slice(i, i + 2));
        }
        resolve(new globalThis.Response(Readable.toWeb(response), { status: response.statusCode, headers }));
      });
      request.on("error", reject);
      request.end();
    });
  };
  h.login = async (next = "/", key = bindings.OWNER_KEY) => {
    const response = await h.request("/_t3/login", {
      method: "POST", headers: { origin: bindings.PUBLIC_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ key, next }).toString(),
    });
    const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
    return { response, cookie };
  };
  h.operator = (action, method = "GET", key = bindings.OPERATOR_KEY, init = {}) => h.request("/_t3/operator/" + action, {
    ...init, method, headers: { authorization: `Bearer ${key}`, ...init.headers },
  });
  h.wake = async () => {
    const response = await h.operator("wake");
    assert.equal(response.status, 200);
    return response.json();
  };
  h.writeWake = (revision, at) => h.operator("wake", at === null ? "DELETE" : "PUT", bindings.OPERATOR_KEY, {
    headers: { "if-match": `"${revision}"`, "content-type": "text/plain" }, body: at ?? undefined,
  });
  h.alarm = async (change = {}) => {
    const namespace = await mf.getDurableObjectNamespace("INSTALLATION", "edge");
    const stub = namespace.get(namespace.idFromName("installation"));
    const response = await stub.fetch("https://installation.invalid/test-alarm", {
      method: "POST", body: JSON.stringify(change),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  h.path = (pathname, method = "GET") => trace.filter(r => new URL(r.url).pathname === pathname && r.method === method);
  return h;
}

function requestAs(cookie, headers = {}, init = {}) {
  return { ...init, headers: { cookie, ...headers } };
}

async function until(predicate, description, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(description);
}

test("login preserves the native pairing target and all denied routes leave Boat untouched", async t => {
  const h = await harness(t);
  const target = "/pair?host=owner%2Etest&token=synthetic%26value";
  const page = await h.request(target, { headers: doc });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="next" value="\/pair\?host=owner%2Etest&amp;token=synthetic%26value"/);
  assert.deepEqual(await (await h.request("/_t3/status")).json(), { ok: true });
  assert.equal((await h.request("/ws", { headers: { upgrade: "websocket" } })).status, 401);
  assert.equal((await h.request("/api/mutate", { method: "POST", body: "ignored" })).status, 401);
  assert.equal((await h.login(target, token(9))).response.status, 401);
  assert.equal((await h.request("/_t3/login", { method: "POST", body: "key=" + bindings.OWNER_KEY })).status, 403);
  const { response, cookie } = await h.login(target + "#native-fragment");
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), target);
  assert.match(response.headers.get("set-cookie"), /^__Host-t3-boat=.+; Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax$/);
  for (const next of [
    "//foreign.example/", "/\\foreign.example/", "/path/..//foreign.example/", "/path/%2e%2e//foreign.example/",
    "/%5f%74%33/ready", "/_t3/operator/status",
  ]) {
    assert.equal((await h.login(next)).response.headers.get("location"), "/");
  }

  assert.equal((await h.request("/api", requestAs(cookie + "; " + cookie))).status, 401);
  assert.equal((await h.request("/api", requestAs(cookie.slice(0, -2) + "AA"))).status, 401);
  assert.equal((await h.request("/ws", requestAs(cookie, { upgrade: "websocket", origin: "https://foreign.example" }))).status, 403);
  assert.equal((await h.request("/api", requestAs(cookie, { origin: "https://foreign.example" }, { method: "POST" }))).status, 403);
  assert.equal((await h.request("/_t3/ready", requestAs(cookie))).status, 404);
  assert.equal((await h.request("/%255f%2574%2533%252Fready", requestAs(cookie))).status, 404);
  assert.equal((await h.operator("status", "GET", bindings.OWNER_KEY)).status, 401);
  assert.equal((await h.request("/_t3/operator/status", requestAs(cookie))).status, 401);
  assert.equal((await h.request("/_t3/logout", requestAs(cookie))).status, 405);
  const out = await h.request("/_t3/logout", requestAs(cookie, { origin: bindings.PUBLIC_ORIGIN }, { method: "POST" }));
  assert.equal(out.status, 303);
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  await h.restart();
  assert.equal((await h.request("/api", requestAs(cookie))).status, 401);
  assert.deepEqual(h.trace, []);
});

test("owner document headers on T3 service routes never request a resume or a retry page", async t => {
  const yesterday = Date.now() - 86_400_000;
  t.mock.method(Date, "now", () => yesterday, { times: 1 });
  const [expired] = (await newSession(config(bindings))).split(";");
  const h = await harness(t);
  const { cookie } = await h.login();
  const session = "/api/auth/session?next=/pair";
  const descriptor = "/.well-known/t3/environment";
  const owner = requestAs(cookie, doc);
  const unavailable = async (path, init = owner) => {
    const response = await h.request(path, init);
    assert.equal(response.status, 503, path);
    assert.equal(response.headers.get("retry-after"), "5", path);
    assert.match(response.headers.get("content-type"), /^application\/json/, path);
    assert.deepEqual(await response.json(), { error: "T3 Code is unavailable" }, path);
  };

  assert.equal((await h.request(session, requestAs(cookie, { ...doc, origin: "https://foreign.example" }))).status, 403);
  assert.equal((await h.request(session, requestAs(expired))).status, 401);
  assert.match(await (await h.request("/", requestAs(expired, doc))).text(), /Sign in to T3 Code/);
  assert.deepEqual(h.trace, []);
  const paths = [
    "/api", "/api/", session, "/api/auth/browser-session", "/api/auth/websocket-ticket/rpc",
    descriptor, "/.well-known/t3/desktop-readiness", "/.well-known/oauth-protected-resource/mcp",
    "/ws", "/ws?orchestrationProtocol=2", "/ws/voice", "/oauth/token", "/mcp", "/mcp/up/fixture",
    "/%61pi%2Fauth/session", "/%252FWS/voice", "/.well-known%5Ct3/environment",
  ];
  for (const path of paths) await unavailable(path);
  await unavailable(session);
  await unavailable(session, requestAs(cookie, { ...doc, "sec-fetch-site": "cross-site" }));
  await unavailable("/threads/fixture", requestAs(cookie, { ...doc, accept: "application/json" }));
  assert.equal(h.path(sandbox).length, paths.length + 3);
  assert.deepEqual(h.trace, h.path(sandbox));
  assert.equal((await (await h.operator("status")).json()).resume, null);

  h.running(-1000);
  await unavailable(session);
  h.running();
  for (const path of [session, descriptor]) {
    const response = await h.request(path, owner);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "app " + path);
  }
  assert.equal((await (await h.operator("status")).json()).autoUntil, 0);
  h.app = () => ({ status: 302, headers: { location: "https://foreign.example/" } });
  await unavailable(session);
});

for (const path of ["/", "/pair", "/settings/general?next=/api", "/apiary"]) {
  test(`owner document ${path} can resume once across retries`, async t => {
    const h = await harness(t);
    const { cookie, response: login } = await h.login(path === "/pair" ? "/pair#token=synthetic" : path);
    assert.equal(login.headers.get("location"), path);
    for (let i = 0; i < 2; i++) {
      const response = await h.request(path, requestAs(cookie, doc));
      assert.equal(response.status, 503);
      assert.match(await response.text(), /id="retry-status"/);
    }
    assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  });
}

test("incomplete ownership prevents browser wake, relay and lease renewal", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  delete h.machine.access;
  assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
  h.running(120_000);
  h.machine.access = null;
  assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
  assert.equal(h.path(sandbox).length, 2);
  assert.equal(h.path("/api/v1/limits").length, 0);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  assert.equal(h.path(sandbox, "PATCH").length, 0);
  assert.equal(h.path("/_t3/ready").length, 0);
  assert.equal(await h.alarm(), null);
});

test("disabled wallet mode blocks both wake paths, even when limits arrive late", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const held = h.delayLimits = Promise.withResolvers();
  t.after(() => held.resolve());
  const visit = h.request("/", requestAs(cookie, doc));
  await until(() => h.path("/api/v1/limits").length === 1, "visit requested limits");
  h.limits.keepGoing.mode = "wallet";
  held.resolve();
  assert.equal((await visit).status, 503);
  assert.equal((await (await h.operator("status")).json()).phase, "limits");
  assert.equal((await h.writeWake(0, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "limits", "scheduled wake refused wallet mode");
  assert.equal((await h.wake()).state, "done");
  assert.equal(h.path("/api/v1/limits").length, 2);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  assert.equal((await (await h.operator("status")).json()).resume, null);
});

test("invalid stops skip capacity and intent, then a completed stop with fail mode can resume", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const visit = () => h.request("/", requestAs(cookie, doc));
  for (const stoppedAt of [new Date(-1).toISOString(), new Date(0).toISOString(), iso(60_000)]) {
    h.machine.stoppedAt = stoppedAt;
    assert.equal((await visit()).status, 503);
    assert.equal((await (await h.operator("status")).json()).phase, "unavailable");
  }
  Object.assign(h.machine, { state: "stopped", stop: { status: "completed" }, stoppedAt: new Date(0).toISOString() });
  assert.equal((await h.writeWake(0, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "unavailable", "alarm rejected the epoch");
  assert.equal(h.path("/api/v1/limits").length, 0);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  assert.equal((await (await h.operator("status")).json()).resume, null);
  h.machine.stoppedAt = iso(-1000);
  h.limits.keepGoing.mode = "fail";
  h.resume = () => { h.running(); return { status: 202 }; };
  assert.equal((await visit()).status, 200);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
});

// Exercise persisted observations and clock changes that cannot be produced by normal provider reads.
function localInstallation() {
  let state;
  const storage = {
    sql: { exec(query, value) {
      if (query.startsWith("INSERT")) state = value;
      return state && query.startsWith("SELECT state") ? [{ state }] : [];
    } },
    getAlarm: async () => null, sync: async () => {},
  };
  const ctx = { storage, blockConcurrencyWhile: fn => fn() };
  const load = () => Object.assign(new Installation(ctx, bindings), { boat: {} });
  return { install: load(), load };
}

test("invalid legacy stops stay latched across pause, status reads and restart", async () => {
  const at = Date.now() - 1000;
  for (const stoppedAt of [-1, 0, null, "1", at + 1, Date.now() + 60_000]) {
    const { install, load } = localInstallation();
    const resume = { stoppedAt, at, status: 202, confirmedAt: stoppedAt === 0 ? null : at };
    install.save({ resume });
    for (const [action, paused] of [["operator-status", false], ["pause", true], ["pause", true],
      ["operator-status", true], ["unpause", false]]) {
      const current = load();
      const response = await current.fetch({ json: async () => ({ action }) });
      assert.equal(response.status, 200);
      const view = await response.json();
      assert.equal(view.paused, paused);
      assert.equal(view.resume, null);
      assert.deepEqual(current.state.resume, resume);
    }
    const current = load();
    const writes = [];
    current.boat = {
      machine: async () => ({ phase: "off", stoppedAt: Date.now() }),
      capacity: async () => true, resume: async () => writes.push("resume"),
      ready: async () => true, extend: async () => writes.push("extend"),
    };
    const generation = current.state.generation;
    assert.equal((await current.observe(() => true, generation)).phase, "resume-unconfirmed");
    current.save({ holdUntil: Date.now() + 120_000 });
    current.boat.machine = async () => ({ phase: "running", expires: Date.now() + 60_000 });
    assert.equal((await current.observe(null, generation)).phase, "ready");
    assert.deepEqual(writes, []);
    assert.deepEqual(load().state.resume, resume);
  }
});

test("dispatch rechecks the stop after syncing intent and restores the previous receipt on clock rollback", async t => {
  const { install, load } = localInstallation();
  const now = Date.now();
  const previous = { stoppedAt: now - 1000, at: now - 900, status: null, confirmedAt: now - 800 };
  install.save({ resume: previous });
  install.boat = { capacity: async () => true, resume: t.mock.fn(), machine: async () => ({ phase: "starting" }) };
  install.ctx.storage.sync = async () => {
    assert.equal(install.status().resume.stoppedAt, now);
    t.mock.method(Date, "now", () => now - 1);
  };
  const result = await install.start({ stoppedAt: now }, () => true, 0);
  assert.equal(result.phase, "unavailable");
  assert.equal(install.boat.resume.mock.callCount(), 0);
  assert.deepEqual(load().status().resume, previous);
});

test("an interrupted sync leaves a visible pending intent and prevents redispatch", async () => {
  const { install, load } = localInstallation();
  const stoppedAt = Date.now() - 1000;
  install.boat.capacity = async () => true;
  install.ctx.storage.sync = async () => { throw new Error("interrupted"); };
  await assert.rejects(install.start({ stoppedAt }, () => true, 0), /interrupted/);
  const current = load();
  const receipt = current.status().resume;
  assert.deepEqual(receipt, { stoppedAt, at: receipt.at, status: null, confirmedAt: null });
  assert.equal((await current.start({ stoppedAt }, () => true, 0)).phase, "starting");
  assert.equal((await current.start({ stoppedAt: stoppedAt + 1 }, () => true, 0)).phase, "resume-unconfirmed");
  const paused = await current.fetch({ json: async () => ({ action: "pause" }) });
  assert.deepEqual((await paused.json()).resume, receipt);
  assert.deepEqual(load().status().resume, receipt);
});

test("simultaneous visits coalesce, lost resume survives restart, and readiness gates both HTTP and sockets", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const api = requestAs(cookie, {}, { method: "POST", body: "submit-once" });
  assert.equal((await h.request("/api/mutate", api)).status, 503);
  assert.equal((await h.request("/pair", requestAs(cookie, { ...doc, "sec-fetch-site": "cross-site" }))).status, 503);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  h.delayLimits = Promise.withResolvers();
  let send = Promise.withResolvers();
  h.resume = () => send.promise;
  const visits = ["/pair?deep=1", "/threads/fixture", "/"].map(path => h.request(path, requestAs(cookie, doc)));
  await until(() => h.path("/api/v1/limits").length === 1, "a visit reached limits");
  h.delayLimits.resolve();
  await until(() => h.path(sandbox + "/resume", "POST").length === 1, "one resume went out");
  const pending = await (await h.operator("status")).json();
  assert.equal(pending.resume.status, null);
  assert.equal(pending.resume.confirmedAt, null);
  send.resolve({ disconnect: true });
  for (const response of await Promise.all(visits)) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.match(await response.text(), /setTimeout/);
  }
  await h.restart();
  assert.equal((await h.request("/pair", requestAs(cookie, doc))).status, 503);
  assert.deepEqual((await (await h.operator("status")).json()).resume, pending.resume);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);

  h.running();
  h.readiness.environmentId = "wrong-environment";
  assert.equal((await h.request("/ws", requestAs(cookie, { upgrade: "websocket" }))).status, 503);
  h.readiness.environmentId = bindings.ENVIRONMENT_ID;
  h.readiness.version = "0.1.19";
  assert.equal((await h.request("/api/mutate", api)).status, 503);
  h.readiness.version = "0.1.18";
  assert.equal(await (await h.request("/pair?deep=1", requestAs(cookie, doc))).text(), "app /pair?deep=1");
  assert.ok((await (await h.operator("status")).json()).resume.confirmedAt);
  assert.equal(h.path("/api/mutate", "POST").length, 0);
  assert.equal(await (await h.request("/api/mutate", api)).text(), "app /api/mutate");
  assert.equal(h.path("/api/mutate", "POST").length, 1);
});

for (const status of [200, 202]) {
  test(`resume HTTP ${status} requires a live Boat readback and readiness`, async t => {
    const h = await harness(t);
    const { cookie } = await h.login();
    h.resume = () => ({ status });
    assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
    assert.equal(h.path(sandbox).length, 2);
    assert.equal(h.path("/_t3/ready").length, 0);
    h.running();
    h.readyStatus = 503;
    assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
    h.readyStatus = 200;
    assert.equal((await h.request("/", requestAs(cookie, doc))).status, 200);
    assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  });
}

test("pause takes effect during a limits read and persists, and no operator request wakes", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  h.delayLimits = Promise.withResolvers();
  const visiting = h.request("/", requestAs(cookie, doc));
  await until(() => h.path("/api/v1/limits").length === 1, "visit reached the in-flight limits request");
  assert.equal((await (await h.operator("pause", "POST")).json()).paused, true);
  h.delayLimits.resolve();
  assert.equal((await visiting).status, 503);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  await h.restart();
  const reads = h.trace.length;
  assert.equal((await (await h.operator("status")).json()).paused, true);
  assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
  assert.equal((await (await h.operator("unpause", "POST")).json()).paused, false);
  assert.equal(h.trace.length, reads);
  h.machine.id = "wrong-id";
  assert.equal((await h.request("/", requestAs(cookie, doc))).status, 503);
  h.machine.id = bindings.BOAT_MACHINE_ID;
  h.limits.keepGoing.enabled = true;
  assert.match(await (await h.request("/", requestAs(cookie, doc))).text(), /included capacity/);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  await h.restart({ ENVIRONMENT_ID: "a-different-environment" });
  assert.equal((await h.operator("status")).status, 503);
});

test("live requests stream and preserve native HTTP auth, cookies and same-install redirects", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  h.running();
  h.releaseStream = Promise.withResolvers();
  t.after(() => h.releaseStream.resolve());
  h.app = r => {
    const path = new URL(r.url).pathname;
    if (path === "/redirect") return {
      status: 302, headers: { location: bindings.BOAT_ORIGIN + "/pair?token=synthetic#native" },
      cookies: ["t3_auth=native; Secure; Path=/; HttpOnly",
        "t3_second=another; Domain=synthetic-8787.on.boat.dev; Path=/",
        "_port_auth=discard; Secure", "__Host-t3-boat=discard; Secure; Path=/"],
    };
    if (path === "/alien") return { status: 302, headers: { location: "https://other-8787.on.boat.dev/leak" } };
    if (path === "/leak") return { status: 302, headers: { location: "/next?auth=" + bindings.RUNTIME_TOKEN } };
  };
  const pairing = await h.request("/redirect", requestAs(cookie + "; t3_auth=native; _port_auth=spoof", {
    origin: bindings.PUBLIC_ORIGIN, "x-forwarded-host": "forged.example", "x-forwarded-proto": "http",
    "x-t3-boat-runtime": "spoof", authorization: "Bearer native-access-token", dpop: "native-proof",
  }));
  assert.equal(pairing.status, 302);
  assert.equal(pairing.headers.get("location"), bindings.PUBLIC_ORIGIN + "/pair?token=synthetic#native");
  assert.deepEqual(pairing.headers.getSetCookie(), [
    "t3_auth=native; Secure; Path=/; HttpOnly", "t3_second=another; Path=/",
  ]);
  const [record] = h.path("/redirect");
  assert.equal(record.headers["x-t3-boat-runtime"], bindings.RUNTIME_TOKEN);
  assert.equal(record.headers.cookie, "t3_auth=native; _port_auth=" + bindings.BOAT_PORT_AUTH);
  assert.equal(record.headers.origin, bindings.BOAT_ORIGIN);
  assert.equal(record.headers["x-forwarded-host"], undefined);
  assert.equal(record.headers["x-forwarded-proto"], "https");
  assert.equal(record.headers.authorization, "Bearer native-access-token");
  assert.equal(record.headers.dpop, "native-proof");

  for (const path of ["/alien", "/leak"]) {
    const denied = await h.request(path, requestAs(cookie));
    assert.equal(denied.status, 503);
    assert.equal(denied.headers.get("location"), null);
  }
  const rejectedAuth = await h.request("/api", requestAs(cookie, { authorization: "Bearer " + bindings.OPERATOR_KEY }));
  assert.equal(rejectedAuth.status, 200);
  assert.equal(h.path("/api")[0].headers.authorization, undefined);
  assert.equal(h.path("/api")[0].headers.origin, undefined);
  assert.equal(await (await h.request("/upload", requestAs(cookie, {}, {
    method: "POST", body: "synthetic streaming upload",
  }))).text(), "synthetic streaming upload");

  const response = await h.request("/stream", requestAs(cookie));
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body.getReader();
  try {
    assert.equal(Buffer.from((await reader.read()).value).toString(), "first\n");
    h.releaseStream.resolve();
    assert.equal(Buffer.from((await reader.read()).value).toString(), "last\n");
    assert.equal((await reader.read()).done, true);
  } finally {
    h.releaseStream.resolve();
    reader.releaseLock();
  }
});

test("an authorized real WebSocket carries native cookies, protocol, text and binary in both directions", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  h.running();
  const response = await h.request("/ws?ticket=native", requestAs(cookie + "; t3_auth=native", {
    upgrade: "websocket", "sec-websocket-protocol": "t3-fixture", origin: bindings.PUBLIC_ORIGIN,
  }));
  assert.equal(response.status, 101);
  assert.equal(response.headers.get("sec-websocket-protocol"), "t3-fixture");
  const socket = response.webSocket;
  socket.accept();
  try {
    const text = once(socket, "message");
    socket.send("hello");
    assert.equal((await text)[0].data, "hello");
    const binary = once(socket, "message");
    socket.send(Uint8Array.from([0, 7, 255]).buffer);
    assert.deepEqual(Array.from(new Uint8Array((await binary)[0].data)), [0, 7, 255]);
  } finally {
    socket.close(1000, "done");
  }
  const [request] = h.path("/ws");
  assert.equal(new URL(request.url).search, "?ticket=native");
  assert.equal(request.headers.cookie, "t3_auth=native; _port_auth=" + bindings.BOAT_PORT_AUTH);
  assert.equal(request.headers.origin, bindings.BOAT_ORIGIN);
  assert.equal(request.headers["sec-websocket-protocol"], "t3-fixture");
});

test("owner hold, release, TTL warning, and a real extend-only DO alarm use included capacity", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const post = requestAs(cookie, { origin: bindings.PUBLIC_ORIGIN }, { method: "POST" });
  assert.equal((await h.request("/_t3/hold", post)).status, 409);
  assert.equal(h.trace.length, 0);
  h.running(120_000);
  const page = await h.request("/", requestAs(cookie, doc));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-t3-boat-lease-warning"), "Boat lease expires soon");
  assert.equal((await h.request("/_t3/hold", post)).status, 303);
  assert.ok((await (await h.operator("status")).json()).holdUntil > Date.now());
  await until(() => h.path(sandbox, "PATCH").length === 1, "DO alarm extended the authorized lease");
  assert.equal(h.path("/api/v1/limits").length, 1);
  let snapshot;
  for (let i = 0; i < 40; i++) {
    snapshot = await (await h.operator("status")).json();
    if (snapshot.renewal === "extended") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(snapshot.renewal, "extended");
  assert.ok(snapshot.ttlSeconds > 800);
  assert.equal((await h.request("/_t3/release", post)).status, 303);
  assert.equal((await (await h.operator("status")).json()).holdUntil, 0);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  assert.equal(h.trace.filter(r => new URL(r.url).pathname.endsWith("/stop")).length, 0);
});

test("denied or ambiguous renewals preserve the live lease and do not replay a PATCH after restart", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  h.running(120_000);
  h.limits.keepGoing.enabled = true;
  const get = () => h.request("/", requestAs(cookie, doc));
  assert.equal((await get()).status, 200);
  await until(() => h.path("/api/v1/limits").length === 1, "alarm rechecked whether renewal was included");
  assert.equal(h.path(sandbox, "PATCH").length, 0);
  await h.restart();
  h.limits.keepGoing.enabled = false;
  h.limits.keepGoing.mode = "invoice";
  assert.equal((await get()).status, 200);
  assert.equal((await (await h.operator("status")).json()).renewal, "limits");
  assert.equal(h.path(sandbox, "PATCH").length, 0);
  await h.restart();
  h.limits.keepGoing.mode = "fail";
  h.extend = () => ({ disconnect: true });
  assert.equal((await get()).status, 200);
  assert.equal((await (await h.operator("status")).json()).renewal, "unconfirmed");
  assert.equal(h.path(sandbox, "PATCH").length, 1);
  await h.restart();
  assert.equal((await get()).status, 200);
  assert.equal(h.path(sandbox, "PATCH").length, 1);
  h.machine.archiveAfter = iso(900_000);
  await h.restart();
  assert.equal((await get()).status, 200);
  assert.equal((await (await h.operator("status")).json()).renewal, "extended");
  assert.equal(h.path(sandbox, "PATCH").length, 1);
});

test("a confirmed resume leaves its stopped epoch latched and permits a later independent stop", async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const visit = () => h.request("/", requestAs(cookie, doc));
  h.resume = () => {
    h.running();
    return { status: 200 };
  };
  assert.equal((await visit()).status, 200);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  h.machine.state = "archived";
  h.machine.archiveAfter = null;
  await h.restart();
  assert.match(await (await visit()).text(), /already attempted to resume/);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  h.machine.stoppedAt = iso(-30_000);
  assert.equal((await visit()).status, 200);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 2);
});

test("wake controls require the operator and use exact UTC and idempotent revisions", async t => {
  const h = await harness(t);
  const path = "/_t3/operator/wake";
  const { cookie } = await h.login();
  const first = iso(60_000);
  assert.equal((await h.wake()).state, "idle");
  assert.equal(await h.alarm(), null);
  for (const method of ["GET", "PUT", "DELETE"]) {
    assert.equal((await h.request(path, requestAs(cookie, {}, { method }))).status, 401);
    assert.equal((await h.operator("wake", method, bindings.OWNER_KEY)).status, 401);
  }
  assert.equal((await h.operator("wake", "POST")).status, 405);
  assert.equal((await h.operator("wake", "PUT")).status, 428);
  for (const value of ["2030-02-30T15:00:00Z", "2030-01-01T24:00:00Z",
    "2030-01-01T15:00:00+00:00", "2030-01-01T15:00:00.1234Z", first + "\n", iso(-1000)]) {
    assert.equal((await h.writeWake(0, value)).status, 400, value);
  }
  assert.equal((await h.wake()).revision, 0);
  assert.deepEqual(h.trace, []);
  await h.restart();
  const candidates = [first, iso(70_000)];
  const responses = await Promise.all(candidates.map(at => h.writeWake(0, at)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 412]);
  // Discard the mutation receipt and recover it with the original precondition.
  const selected = candidates[responses.findIndex(r => r.ok)];
  const replay = await (await h.writeWake(0, selected)).json();
  assert.deepEqual(replay, await h.wake());
  assert.equal(replay.revision, 1);
  assert.equal(replay.wakeAt, selected);
  assert.deepEqual(replay.alarm, { at: Date.parse(selected), state: "confirmed" });
  const second = iso(80_000);
  assert.equal((await h.writeWake(1, second)).status, 200);
  assert.equal(await h.alarm(), Date.parse(second));
  assert.equal((await h.writeWake(0, selected)).status, 412);
  assert.equal((await h.writeWake(1, null)).status, 412);
  assert.equal((await h.writeWake(2, null)).status, 200);
  const cancelled = await (await h.writeWake(2, null)).json();
  assert.equal(cancelled.revision, 3);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(await h.alarm(), null);
  assert.deepEqual(h.trace, []);
  assert.deepEqual(Object.keys(await (await h.operator("status")).json()).sort(),
    ["phase", "paused", "observedAt", "expiresAt", "ttlSeconds", "renewal", "holdUntil",
      "activityUntil", "autoUntil", "resume"].sort());
});

test("early, missing, late, cancelled and duplicate alarm deliveries fail closed", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const distant = iso(60_000);
  assert.equal((await h.writeWake(0, distant)).status, 200);
  assert.equal((await h.writeWake(1, iso(70_000))).status, 200);
  const current = await h.wake();
  await h.alarm({ at: Date.now() + 100 });
  await until(async () => await h.alarm() === current.alarm.at, "stale early alarm restored the current time");
  assert.deepEqual(h.trace, []);
  await h.alarm({ at: null });
  assert.equal((await h.wake()).alarm.state, "missing");
  assert.equal(await h.alarm(), null);
  assert.equal((await h.writeWake(1, current.wakeAt)).status, 200);
  assert.equal(await h.alarm(), current.alarm.at);
  await h.alarm({ at: Date.now() + 100, makeLate: true });
  await until(async () => await h.alarm() === null, "late alarm was delivered");
  assert.equal((await h.wake()).state, "missed");
  assert.equal((await h.writeWake(2, iso(60_000))).status, 200);
  assert.equal((await h.writeWake(3, null)).status, 200);
  for (let i = 0; i < 2; i++) {
    await h.alarm({ at: Date.now() + 100 });
    await until(async () => await h.alarm() === null, "obsolete delivery was discarded");
    assert.equal((await h.wake()).state, "cancelled");
  }
  const lost = iso(300);
  assert.equal((await h.writeWake(4, lost)).status, 200);
  await h.alarm({ at: null });
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(lost) - Date.now() + 40)));
  assert.equal((await h.writeWake(4, lost)).status, 503);
  assert.equal(await h.alarm(), null);
  assert.deepEqual(h.trace, []);
});

for (const control of ["cancel", "replace", "pause"]) {
  test(`${control} fences scheduled wake during Boat capacity read`, { timeout: 12_000 }, async t => {
    const h = await harness(t);
    const held = h.delayLimits = Promise.withResolvers();
    t.after(() => held.resolve());
    assert.equal((await h.writeWake(0, iso(500))).status, 200);
    await until(() => h.path("/api/v1/limits").length === 1, "alarm reached the capacity check");
    if (control === "pause") {
      assert.equal((await h.operator("pause", "POST")).status, 200);
      assert.equal((await h.writeWake(2, iso(60_000))).status, 409);
      assert.equal((await h.wake()).state, "disarmed");
      assert.equal(await h.alarm(), null);
      held.resolve();
      await until(async () => (await h.alarm({ details: true })).completed === 1,
        "paused wake finished without a resume");
      assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
      await h.restart();
      assert.equal((await h.wake()).paused, true);
      await h.alarm({ at: Date.now() + 100 });
      await until(async () => await h.alarm() === null, "paused delivery was discarded");
      assert.equal((await h.operator("unpause", "POST")).status, 200);
      assert.equal((await h.wake()).state, "disarmed");
      assert.equal(await h.alarm(), null);
      assert.equal((await h.writeWake(0, iso(60_000))).status, 412);
    } else {
      const next = control === "cancel" ? null : iso(60_000);
      assert.equal((await h.writeWake(1, next)).status, 200);
      const revision = await h.wake();
      assert.equal(revision.wakeAt, next);
      held.resolve();
      await until(async () => (await h.alarm({ details: true })).completed === 1,
        "old reconciliation exited after losing authority");
      assert.deepEqual(await h.wake(), revision);
    }
    held.resolve();
    assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
    if (control === "pause") {
      h.resume = () => { h.running(); return { status: 202 }; };
      assert.equal((await h.writeWake(2, iso(500))).status, 200);
      await until(async () => (await h.wake()).phase === "ready", "explicit wake after unpause became ready");
      assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
    }
  });
}

test("scheduled wake checks personal ownership, capacity and same-host readiness", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  h.machine.access = "viewer";
  assert.equal((await h.writeWake(0, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "unavailable", "wrong Boat owner was denied");
  assert.equal(h.path("/api/v1/limits").length, 0);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  h.machine.access = "owner";
  h.limits.activeSandboxes = h.limits.maxActiveSandboxes;
  assert.equal((await h.writeWake(1, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "limits", "full capacity was denied");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  assert.equal(h.path("/_t3/ready").length, 0);
  h.running();
  h.readiness.environmentId = "wrong-environment";
  assert.equal((await h.writeWake(2, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "unavailable", "wrong runtime was denied");
  assert.equal(h.path("/_t3/ready").length, 1);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
});

test("unattended alarm survives restart and resolves a lost resume reply by readback", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const at = iso(1500);
  h.resume = () => { h.running(); return { disconnect: true }; };
  h.readyStatus = 503;
  assert.equal((await h.writeWake(0, at)).status, 200);
  await h.restart();
  assert.equal((await h.wake()).wakeAt, at);
  await until(async () => (await h.wake()).phase === "starting", "real wake attempted and read back readiness");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  const operation = (await (await h.operator("status")).json()).resume;
  assert.ok(operation.at >= Date.parse(at));
  assert.equal(operation.status, null);
  assert.equal(operation.confirmedAt, null);
  await h.restart();
  h.readyStatus = 200;
  await until(async () => (await h.wake()).phase === "ready", "read-only follow-up confirmed readiness", 480);
  assert.equal((await h.wake()).state, "done");
  assert.equal((await h.wake()).alarm.at, null);
  assert.ok((await (await h.operator("status")).json()).resume.confirmedAt);
  assert.equal((await (await h.operator("status")).json()).activityUntil, 0);
  await h.alarm({ at: Date.now() + 100 });
  await until(async () => await h.alarm() === null, "duplicate alarm was discarded after readiness");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  assert.equal(h.path(sandbox, "PATCH").length, 0);
});

test("browser and due alarm share one resume intent and both observe readiness", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const held = h.delayLimits = Promise.withResolvers();
  t.after(() => held.resolve());
  const at = iso(500);
  assert.equal((await h.writeWake(0, at)).status, 200);
  const visit = h.request("/workspace", requestAs(cookie, doc));
  await until(() => h.path("/api/v1/limits").length === 1, "browser reached capacity ahead of the timer");
  await until(async () => (await h.wake()).state === "observing", "scheduled wake joined the browser");
  h.resume = () => { h.running(); return { status: 202 }; };
  held.resolve();
  assert.equal(await (await visit).text(), "app /workspace");
  await until(async () => (await h.wake()).phase === "ready", "alarm observed the same readiness");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  assert.equal(h.path("/api/v1/limits").length, 1);
});

test("a due wake still starts when it joins a read-only admission", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  const held = h.delayMachine = Promise.withResolvers();
  t.after(() => held.resolve());
  h.resume = () => { h.running(); return { status: 202 }; };
  assert.equal((await h.writeWake(0, iso(500))).status, 200);
  const probe = h.request("/api", requestAs(cookie));
  await until(() => h.path(sandbox).length === 1, "read-only admission reached Boat");
  await until(async () => (await h.wake()).state === "observing", "wake joined the read-only request");
  held.resolve();
  assert.equal((await probe).status, 503);
  await until(async () => (await h.wake()).phase === "ready", "alarm became ready without browser wake authority");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
});

test("another scheduled wake cannot replay an uncertain resume for the same stop", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  h.resume = () => ({ disconnect: true });
  assert.equal((await h.writeWake(0, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "starting", "uncertain resume stayed pending");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  await h.restart();
  assert.equal((await h.writeWake(1, iso(500))).status, 200);
  await until(async () => (await h.wake()).phase === "starting", "second plan observed the prior intent");
  assert.equal(h.path(sandbox + "/resume", "POST").length, 1);
  assert.equal(h.path("/api/v1/limits").length, 1);
});

test("wake replacement and cancellation preserve earlier renewal",
  { timeout: 12_000 }, async t => {
    const h = await harness(t);
    const { cookie } = await h.login();
    // A seven-minute lease renews in two minutes. Both wakes stay beyond the test timeout.
    h.running(420_000);
    assert.equal((await h.request("/", requestAs(cookie, doc))).status, 200);
    const renewal = await h.alarm();
    assert.equal(renewal, Date.parse(h.machine.archiveAfter) - 300_000);
    const later = new Date(renewal + 60_000).toISOString();
    assert.equal((await h.writeWake(0, later)).status, 200);
    assert.deepEqual((await h.wake()).alarm, { at: renewal, state: "waiting-for-renewal" });
    const earlier = new Date(renewal - 60_000).toISOString();
    assert.equal((await h.writeWake(1, earlier)).status, 200);
    assert.equal(await h.alarm(), Date.parse(earlier));
    assert.equal((await h.writeWake(2, null)).status, 200);
    assert.equal((await h.wake()).state, "cancelled");
    assert.equal(await h.alarm(), renewal);
    assert.equal((await h.writeWake(3, later)).status, 200);
    assert.deepEqual((await h.wake()).alarm, { at: renewal, state: "waiting-for-renewal" });
    assert.equal(h.path(sandbox, "PATCH").length, 0);
    assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
  });

test("a real renewal alarm rearms the wake", { timeout: 12_000 }, async t => {
  const h = await harness(t);
  const { cookie } = await h.login();
  // Arm the wake first so no setup has to beat the short lease's renewal alarm.
  const later = iso(60_000);
  assert.equal((await h.writeWake(0, later)).status, 200);
  h.running(120_000);
  assert.equal((await h.request("/", requestAs(cookie, doc))).status, 200);
  await until(async () => (await h.alarm({ details: true })).completed === 1,
    "the worker completed the renewal alarm");
  assert.equal((await (await h.operator("status")).json()).renewal, "extended");
  assert.deepEqual((await h.wake()).alarm, { at: Date.parse(later), state: "confirmed" });
  assert.equal(h.path(sandbox, "PATCH").length, 1);
  assert.equal(h.path(sandbox + "/resume", "POST").length, 0);
});
