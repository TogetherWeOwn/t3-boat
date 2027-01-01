import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { X509Certificate, createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const loopback = "127.0.0.1";

export async function until(label, check, milliseconds = 30_000) {
  const deadline = performance.now() + milliseconds;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

// CONNECT only the synthetic bookmark to Miniflare's HTTPS listener. Dropping
// the tunnels forces a browser reconnect without changing T3 or its cookies.
export async function bookmarkTunnel(origin, destination) {
  const sockets = new Set();
  const server = createServer((_request, reply) => reply.writeHead(403).end());
  server.on("connect", (request, browser, head) => {
    if (request.url !== origin.hostname + ":443") {
      browser.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect(Number(destination.port), loopback);
    sockets.add(browser);
    browser.on("error", () => upstream.destroy());
    upstream.on("error", () => browser.destroy());
    browser.on("close", () => {
      sockets.delete(browser);
      upstream.destroy();
    });
    upstream.on("close", () => browser.destroy());
    upstream.once("connect", () => {
      browser.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      browser.pipe(upstream).pipe(browser);
    });
  });
  server.listen(0, loopback);
  await once(server, "listening");
  const drop = () => { for (const socket of sockets) socket.destroy(); };
  return {
    address: `http://${loopback}:${server.address().port}`,
    drop,
    close() {
      drop();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

export async function chromium(settings, tunnel, certificate, start) {
  const pubkey = new X509Certificate(readFileSync(certificate)).publicKey;
  const spki = createHash("sha256").update(pubkey.export({ type: "spki", format: "der" })).digest("base64");
  const browser = start(settings.chromium, [
    "--headless", "--user-data-dir=chromium", "--remote-debugging-pipe",
    "--no-first-run", "--no-default-browser-check", "--lang=en-US", "--disable-background-networking",
    "--disable-component-update", "--disable-quic", "--disable-sync",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-bypass-list=<-loopback>", `--proxy-server=${tunnel.address}`,
    `--ignore-certificate-errors-spki-list=${spki}`,
    ...(settings.noBrowserSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const [send, receive] = browser.stdio.slice(3);
  let serial = 0;
  const calls = new Map();
  const events = new Map();
  let input = "";
  receive.setEncoding("utf8").on("data", chunk => {
    input += chunk;
    let end;
    while ((end = input.indexOf("\0")) !== -1) {
      const { id, method, result, error, sessionId, params } = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      if (id) {
        calls.get(id)?.(error, result);
      } else {
        events.get(sessionId)?.(method, params);
      }
    }
  });
  send.on("error", () => {});
  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(new Error("Chromium command timed out: " + method));
      }, 12_000);
      calls.set(id, (error, result) => {
        clearTimeout(timer);
        calls.delete(id);
        if (error) reject(new Error("Chromium command failed: " + method));
        else resolve(result);
      });
      send.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
  await Promise.race([
    cdp("Browser.getVersion"),
    once(browser, "exit").then(() => { throw new Error("Chromium exited at startup"); }),
  ]);
  return async function tab() {
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => cdp(method, params, sessionId);
    const network = [];
    events.set(sessionId, (method, params) => {
      if (method === "Network.responseReceived" || method.startsWith("Network.webSocket")) {
        network.push({ method, ...params });
      }
    });
    await call("Network.enable");
    return {
      network,
      async go(url) {
        const { errorText } = await call("Page.navigate", { url });
        assert.ok(!errorText, "Chromium navigation failed");
      },
      reload: () => call("Page.reload"),
      async evaluate(expression) {
        const { result, exceptionDetails } = await call("Runtime.evaluate", {
          expression, awaitPromise: true, returnByValue: true,
        });
        assert.ok(!exceptionDetails, "browser expression failed");
        return result.value;
      },
      cookies: async url => (await call("Network.getCookies", { urls: [url] })).cookies,
    };
  };
}
