import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { leasePage, loginPage, waitingPage } from "../src/pages.js";

const scriptFrom = html => /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(html);

test("sign-in escapes the return path, keeps the fragment in the browser, and describes a failed key", async () => {
  const page = loginPage('/pair?target="><&', true);
  const html = await page.text();
  const [, nonce, script] = scriptFrom(html);
  assert.equal(page.status, 401);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "origin");
  assert.equal(page.headers.get("content-security-policy"),
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  assert.match(html, /name="next" value="\/pair\?target=&quot;&gt;&lt;&amp;"/);
  assert.match(html, /method="post" action="\/_t3\/login"/);
  assert.match(html, /role="alert">Sign-in failed/);
  assert.match(html, /aria-describedby="key-error key-help"/);
  const form = { action: "https://fixture.invalid/_t3/login" };
  runInNewContext(script, {
    document: { querySelector: () => form },
    location: { hash: "#synthetic-pairing" },
  });
  assert.equal(form.action, "https://fixture.invalid/_t3/login#synthetic-pairing");
});

function runRetry(html, clock, history, reload) {
  const retry = { hidden: true };
  const status = html.includes('id="retry-status"') ? { textContent: "" } : null;
  let timer;
  const listeners = new Map();
  runInNewContext(scriptFrom(html)[2], {
    Date: { now: () => clock.now },
    document: { getElementById: id => id === "retry" ? retry : status },
    history,
    location: { reload },
    setTimeout: (callback, delay) => (timer = { callback, delay }),
    clearTimeout: () => { timer = undefined; },
    addEventListener: (type, listener) => listeners.set(type, listener),
  });
  assert.equal(retry.hidden, false);
  return { retry, status, listeners, timer: () => timer };
}

test("wake retries share one seven-minute deadline across reloads, then a manual retry starts a new attempt", async () => {
  const page = waitingPage("starting");
  const html = await page.text();
  assert.equal(page.status, 503);
  assert.equal(page.headers.get("retry-after"), "5");
  assert.match(html, /role="status"/);
  const clock = { now: 1_000 };
  const history = { state: null, replaceState(state) { this.state = state; } };
  let reloads = 0;
  const load = () => runRetry(html, clock, history, () => { reloads++; });

  let view = load();
  const deadline = history.state.t3RetryDeadline;
  assert.equal(deadline, 421_000);
  assert.match(view.status.textContent, /up to 7 minutes/);
  assert.equal(view.timer().delay, 5_000);
  clock.now += view.timer().delay;
  view.timer().callback();
  assert.equal(reloads, 1);

  view = load();
  assert.equal(history.state.t3RetryDeadline, deadline);
  view.retry.onclick();
  assert.equal(reloads, 2);
  assert.equal(history.state.t3RetryDeadline, deadline);

  clock.now = deadline - 1_000;
  view = load();
  assert.equal(view.timer().delay, 1_000);
  const pending = view.timer();
  view.listeners.get("pagehide")();
  assert.equal(view.timer(), undefined);
  view.listeners.get("pageshow")({ persisted: true });
  assert.equal(view.timer().delay, pending.delay);
  clock.now = deadline;
  view.timer().callback();
  assert.equal(reloads, 2);
  assert.match(view.status.textContent, /Automatic retries have stopped. Select Retry/);

  view = load();
  assert.match(view.status.textContent, /Automatic retries have stopped/);
  assert.equal(view.timer(), undefined);
  view.retry.onclick();
  assert.equal(reloads, 3);
  assert.equal(history.state, null);
  view = load();
  assert.equal(history.state.t3RetryDeadline, deadline + 420_000);
  assert.equal(view.timer().delay, 5_000);
});

test("blocked and cross-site wake pages stay manual, including when a deadline was already set", async () => {
  for (const [phase, visit, message] of [
    ["paused", true, /operator has paused/],
    ["limits", true, /included capacity/],
    ["resume-unconfirmed", true, /already attempted to resume/],
    ["lease-expired", true, /lease has expired/],
    ["unavailable", true, /could not verify/],
    ["constructor", true, /could not verify/],
    ["off", false, /T3 Code is offline/],
    ["starting", false, /starting the machine/],
  ]) {
    const html = await waitingPage(phase, visit).text();
    const history = { state: { t3RetryDeadline: 400_000 }, replaceState(state) { this.state = state; } };
    let reloads = 0;
    const view = runRetry(html, { now: 1_000 }, history, () => { reloads++; });
    assert.match(html, message);
    assert.equal(view.timer(), undefined, phase);
    assert.equal(reloads, 0);
    view.retry.onclick();
    assert.equal(reloads, 1);
    assert.equal(history.state, null);
  }
});

test("lease shows expiry, hold state and a failed hold with the original POST controls", async () => {
  const held = await leasePage({ ttlSeconds: 30, holdUntil: Date.now() + 750_000 }).text();
  assert.match(held, /about 1 minute left/);
  assert.match(held, /lease expires soon/);
  assert.match(held, /Hold active for about 13 minutes/);
  assert.match(held, /method="post" action="\/_t3\/release"/);
  assert.match(held, /method="post" action="\/_t3\/logout"/);
  assert.match(held, /href="\/">Open T3 Code/);

  const conflict = leasePage({ ttlSeconds: 0, holdUntil: 0, paused: true }, 409);
  assert.equal(conflict.status, 409);
  const expired = await conflict.text();
  assert.match(expired, /lease has expired/);
  assert.match(expired, /gateway is paused/);
  assert.match(expired, /role="alert">Open T3 Code and wait/);
  assert.match(expired, /No active hold/);
  assert.match(expired, /method="post" action="\/_t3\/hold"/);

  const unknown = await leasePage({ ttlSeconds: null, holdUntil: 0 }).text();
  assert.match(unknown, /no current lease observation/);
});
