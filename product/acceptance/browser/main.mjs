import { setTimeout as delay } from "node:timers/promises";
import { VERSION } from "../../edge/src/protocol.js";
import { browser } from "./chromium.mjs";
import { observe } from "./observe.mjs";
import { check, distinct, input, reserve, restore, sessions } from "./private.mjs";

const now = () => new Date().toISOString();
const visits = [];
const stop = new AbortController();
let stage = "arguments", reservation;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop.abort());

async function until(test, seconds = 45) {
  const end = performance.now() + seconds * 1000;
  do {
    stop.signal.throwIfAborted();
    const value = await test();
    if (value) return value;
    await delay(200);
  } while (performance.now() < end);
  throw new Error();
}

// These functions run in the current document.
function login(url, key) {
  if (location.href !== url || document.readyState === "loading") return false;
  const field = document.querySelector("input#key[type=password][name=key]");
  if (!field || field.form.method !== "post" ||
      field.form.action !== location.origin + "/_t3/login" + location.hash) return false;
  if (key) {
    field.value = key;
    field.form.requestSubmit();
  }
  return true;
}

async function authenticated(origin, id, version) {
  if (location.origin !== origin || location.hash) return false;
  const read = async path => {
    const response = await fetch(path, { redirect: "error", cache: "no-store" });
    if (response.status !== 200) return {};
    return response.json();
  };
  const descriptor = await read("/.well-known/t3/environment");
  return descriptor.environmentId === id && descriptor.serverVersion === version &&
    (await read("/api/auth/session")).authenticated === true;
}

function visible(origin, row, title) {
  if (location.origin !== origin || location.hash || document.visibilityState !== "visible") return false;
  return [...document.querySelectorAll("li[data-thread-item] [data-sidebar-row] span")].some(node => {
    if (node.innerText !== title || node.closest("li").dataset.threadItem !== row ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
}

function visit(config, index) {
  const { origin, ownerKey, links, title, environmentId } = config;
  const network = observe(config);
  const chrome = browser(origin, network.event, stop);
  const report = { visit: index + 1, stage: "browser" };
  let tab;
  const shown = thread => tab.evaluate(visible, origin, environmentId + ":" + thread, title);

  return {
    report, close: chrome.close,
    async prepare(saved) {
      tab = await chrome.open();
      if (saved) await tab.call("Network.setCookies", { cookies: saved.map(cookie => ({
        ...cookie, url: origin + "/", secure: true, httpOnly: true, path: "/", sameSite: "Lax",
      })) });
    },
    async run(expected) {
      const url = links?.[index] ?? origin + "/";
      report.stage = "navigation";
      report.start = now();
      if (!title) {
        // Check the unauthenticated API from the empty tab. The gateway
        // login document deliberately forbids fetches with its CSP.
        report.stage = "anonymous-api";
        const frameId = (await tab.call("Page.getFrameTree")).frameTree.frame.id;
        const { resource } = await tab.call("Network.loadNetworkResource", {
          frameId, url: origin + "/api/auth/session", options: { disableCache: true, includeCredentials: false },
        });
        check(resource.httpStatusCode === 401);
      }
      await tab.go(url);
      if (!title || ownerKey) {
        report.stage = "login";
        await until(() => tab.evaluate(login, url, ownerKey));
        if (!title) {
          check(network.document === 200);
          report.stage = "denied";
          report.end = now();
          return;
        }
        await until(() => {
          check(network.document !== 401);
          if (network.documents > 1) report.stage = "pairing";
          check(!network.pair || network.pair === 200);
          return network.pair === 200;
        });
      } else {
        report.stage = "startup";
        // Let the gateway's own waiting page handle cold retries.
        await until(() => {
          check(!network.document || [503, 200].includes(network.document));
          return network.document === 200;
        }, 420);
      }
      // The pairing response can precede a full navigation to the app.
      report.stage = "thread-rpc";
      const socket = await until(network.live);
      check(!expected || socket.thread === expected);
      report.stage = "descriptor-session";
      check(await tab.evaluate(authenticated, origin, environmentId, VERSION));
      report.stage = "visible-thread";
      await until(() => shown(socket.thread));
      const { cookies } = await tab.call("Network.getCookies", { urls: [origin + "/"] });
      const profile = sessions(cookies, new URL(origin).hostname);
      check(!socket.closed);
      report.stage = "verified";
      report.end = now();
      return { thread: socket.thread, profile };
    },
    async reconnect(thread) {
      report.stage = "reconnect";
      const reconnected = network.cut();
      report.drop = now();
      chrome.drop();
      await until(reconnected);
      check(await shown(thread) && reconnected());
      report.reconnected = now();
      report.stage = "verified";
    },
  };
}

async function main(mode, path, ...extra) {
  check(!extra.length && ["pair", "reconnect", "anonymous"].includes(mode) && path &&
    process.platform === "linux" && Number(process.versions.node.split(".")[0]) >= 22);
  stage = "input";
  const config = input(mode, path);
  stage = "profiles";
  if (mode === "pair") {
    reservation = reserve(config);
    reservation.available();
  }
  const saved = mode === "reconnect" ? restore(config) : null;
  stage = "visits";
  visits.push(visit(config, 0));
  if (mode !== "anonymous") visits.push(visit(config, 1));
  await Promise.all(visits.map((v, i) => v.prepare(saved?.profiles[i])));
  stop.signal.throwIfAborted();
  const results = await Promise.all(visits.map(v => v.run(saved?.thread)));
  stop.signal.throwIfAborted();
  if (mode === "anonymous") return;
  stage = "profiles";
  const [{ thread }, second] = results;
  check(thread === second.thread);
  const profiles = results.map(result => result.profile);
  distinct(profiles);
  if (saved) {
    stage = "reconnect";
    await visits[0].reconnect(thread);
  } else reservation.save(thread, profiles);
}

process.umask(0o077);
let ok = false;
try {
  await main(...process.argv.slice(2));
  ok = true;
} catch {
  // Never emit exceptions, browser data, input or paths.
} finally {
  if (!ok) {
    stop.abort();
    for (const { report } of visits) report.end ??= now();
  }
  const cleanup = await Promise.allSettled(visits.map(v => v.close()));
  try {
    reservation?.close();
    check(cleanup.every(r => r.status === "fulfilled"));
  } catch { ok = false; stage = "cleanup"; }
  if (!ok) process.exitCode = 1;
  console.log(JSON.stringify({ outcome: process.exitCode ? "FAIL" : "PASS",
    failure: process.exitCode ? stage : undefined, at: now(), visits: visits.map(v => v.report) }));
}
