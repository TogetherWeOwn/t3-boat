import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { observe } from "./observe.mjs";
import { input, reserve, restore } from "./private.mjs";

const origin = "https://private.example.test";
const fixture = { origin, title: "Test canoe", environmentId: "demo", ownerKey: "A".repeat(43),
  links: ["abcdefghijkl", "mnopqrstuvwx"].map(token => origin + "/pair#token=" + token) };

function setup(t) {
  const dir = mkdtempSync("/tmp/t3-browser-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "input");
  const write = changes => writeFileSync(path, JSON.stringify({ ...fixture, ...changes }), { mode: 0o600 });
  write({});
  return { path, write };
}

test("private files and exact URL bindings", t => {
  const { path, write } = setup(t);
  const read = () => input("pair", path);
  assert.equal(read().origin, origin);
  symlinkSync(path, path + "-link");
  assert.throws(() => input("pair", path + "-link"));
  chmodSync(path, 0o640);
  assert.throws(read);
  chmodSync(path, 0o600);
  for (const bad of ["http://private.example.test", origin + "/", origin + ":443", "https://boat.dev"]) {
    write({ origin: bad, links: fixture.links.map(link => link.replace(origin, bad)) });
    assert.throws(read);
  }
  const [first, second] = fixture.links;
  for (const link of [first, second.replace("https:", "http:"), second.replace("private", "elsewhere"),
    second.replace("private", "user@private"), second.replace("#", "?"), second + "&extra=1"]) {
    write({ links: [first, link] });
    assert.throws(read);
  }
});

test("publish once, refuse duplicate sessions, wrong pins and expired state", t => {
  const { path } = setup(t);
  const config = input("pair", path);
  const slot = reserve(config);
  slot.available();
  assert.throws(() => reserve(config));
  const profiles = [1, 2].map(n => ["__Host-t3-boat", "t3_session_3773_000000000000"].map(name =>
    ({ name, value: "test" + n, expires: Date.now() / 1000 + 300 })));
  slot.save("thread", profiles);
  slot.close();
  assert.deepEqual(restore(config).profiles, profiles);
  assert.throws(() => restore({ ...config, pin: "other" }));
  const before = readFileSync(config.state);
  const script = fileURLToPath(new URL("../../../scripts/check-live-browser", import.meta.url));
  const result = spawnSync(script, ["pair", path], { encoding: "utf8", env: { PATH: process.env.PATH,
    CHROMIUM: "/nonexistent" } });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\{"outcome":"FAIL","failure":"profiles","at":"[0-9T:Z.-]+","visits":\[\]\}\n$/);
  assert.deepEqual(readFileSync(config.state), before);
  for (const value of ["test1", "test2"]) {
    profiles[1][1] = { ...profiles[1][1], value, expires: value === "test1" ? Date.now() / 1000 + 300 : 0 };
    writeFileSync(config.state, JSON.stringify({ pin: config.pin, thread: "thread", profiles }));
    assert.throws(() => restore(config));
  }
});

test("match the shell snapshot and require RPC on a new socket after closure", () => {
  const n = observe(fixture);
  const event = (requestId, method, params) => n.event("Network.webSocket" + method, { requestId, ...params });
  function open(id, scheme = "wss") {
    event(id, "Created", { url: scheme + "://private.example.test/ws?orchestrationProtocol=2" });
    event(id, "HandshakeResponseReceived", { response: { status: 101 } });
  }
  const frame = (id, dir, msg) => event(id, "Frame" + dir, {
    response: { opcode: 1, payloadData: JSON.stringify(msg) },
  });
  const request = { _tag: "Request", id: 0, tag: "orchestration.subscribeShell" };
  const reply = { _tag: "Chunk", requestId: 0, values: [{ ids: ["thread"],
    snapshot: { threads: [{ id: 0, title: fixture.title }] } }] };
  assert.throws(() => open("bad", "ws"));
  open("a");
  frame("a", "Sent", request);
  frame("a", "Received", { ...reply, requestId: 1 });
  assert.equal(n.live(), undefined);
  frame("a", "Received", reply);
  assert.equal(n.live().thread, "thread");
  const back = n.cut();
  open("b");
  assert.ok(!back());
  event("a", "Closed");
  frame("b", "Received", reply);
  assert.ok(!back());
  frame("b", "Sent", request);
  frame("b", "Received", reply);
  assert.ok(back());
  n.event("Network.responseReceived", { type: "Document", response: { url: origin, status: 200 } });
  assert.throws(back);
});
