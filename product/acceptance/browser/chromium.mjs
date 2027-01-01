import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { check } from "./private.mjs";

const loopback = "127.0.0.1";

// Opaque CONNECT tunnels keep TLS in Chromium and let us cut just one
// profile's transport. No alternate authorities, HTTP or direct DNS fallback.
function tunnel(host) {
  const sockets = new Set();
  const server = createServer((_, res) => res.writeHead(403).end());
  const track = socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  server.on("connection", track);
  server.on("connect", (req, browser, head) => {
    if (req.url !== host + ":443") return browser.destroy();
    const upstream = connect(443, host);
    track(upstream);
    browser.on("close", () => upstream.destroy());
    upstream.on("close", () => browser.destroy());
    upstream.once("connect", () => {
      browser.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      browser.pipe(upstream).pipe(browser);
    });
  });
  const drop = () => { for (const socket of sockets) socket.destroy(); };
  return { server, drop, close() { server.close(); drop(); } };
}

// DevTools pipe, never a debugging port. Discard all browser diagnostics,
// response bodies and raw events as soon as the relevant checks are done.
function pipe(child, observe, stop) {
  const [send, receive] = child.stdio.slice(3);
  const pending = new Map();
  let serial = 0, input = "", failed = false;
  function cancel() {
    for (const finish of pending.values()) finish();
  }
  stop.signal.addEventListener("abort", cancel, { once: true });
  function fail() {
    failed = true;
    cancel();
    stop.abort();
  }
  child.on("error", fail).on("exit", fail);
  send.on("error", fail);
  receive.on("error", fail).on("end", fail).setEncoding("utf8").on("data", chunk => {
    input += chunk;
    let end;
    while ((end = input.indexOf("\0")) !== -1) {
      const message = input.slice(0, end);
      input = input.slice(end + 1);
      try {
        const { id, result, sessionId, method, params } = JSON.parse(message);
        if (id) pending.get(id)?.(result);
        else if (sessionId) observe(method, params);
      } catch { fail(); }
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    check(!failed && (!stop.signal.aborted || method === "Browser.close"));
    const id = ++serial;
    const finish = result => {
      clearTimeout(timer);
      pending.delete(id);
      if (result) resolve(result);
      else reject(new Error());
    };
    const timer = setTimeout(finish, 30_000);
    pending.set(id, finish);
    send.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

export function browser(origin, observe, stop) {
  const home = mkdtempSync("/tmp/t3-smoke-");
  const proxy = tunnel(new URL(origin).hostname);
  let child, exited, cdp;
  async function open() {
    proxy.server.listen(0, loopback);
    await once(proxy.server, "listening");
    stop.signal.throwIfAborted();
    child = spawn(process.env.CHROMIUM || "chromium", [
      "--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-component-update", "--disable-sync", "--disable-quic", "--disable-extensions",
      "--window-size=1440,1000",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-bypass-list=<-loopback>", "--proxy-server=http://127.0.0.1:" + proxy.server.address().port,
      "--user-data-dir=" + home + "/profile", "--remote-debugging-pipe", "about:blank",
    ], {
      cwd: home, detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env: { HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: home, LANG: "C.UTF-8", PATH: process.env.PATH },
    });
    exited = once(child, "exit").catch(() => {});
    cdp = pipe(child, observe, stop);
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => cdp(method, params, sessionId);
    await call("Network.enable");
    return {
      call,
      async go(url) {
        check(new URL(url).origin === origin);
        const { errorText } = await call("Page.navigate", { url });
        check(!errorText);
      },
      async evaluate(fn, ...args) {
        const expression = "(" + fn + ")(..." + JSON.stringify(args) + ")";
        const { result, exceptionDetails } = await call("Runtime.evaluate", {
          expression, awaitPromise: true, returnByValue: true,
        });
        check(!exceptionDetails);
        return result.value;
      },
    };
  }
  async function close() {
    proxy.close();
    if (child?.pid) {
      void cdp("Browser.close").catch(() => {});
      await Promise.race([exited, delay(2000, null, { ref: false })]);
      try { process.kill(-child.pid, "SIGKILL"); } catch (e) { check(e.code === "ESRCH"); }
      await exited;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
  return { open, drop: proxy.drop, close };
}
