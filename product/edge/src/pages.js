function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function page(title, content, status = 200, script = "", headers = {}) {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  :root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif }
  main { margin: 12vh auto; width: min(32rem, calc(100vw - 3rem)) }
  h1 { line-height: 1.15; font-size: 2rem }
  label, input { display: block }
  input, button { font: inherit; margin: .4rem 0 1rem; padding: .5rem .75rem }
  input { width: min(25rem, 90%); border: 1px solid; border-radius: .25rem }
  button { cursor: pointer }
</style>
<main><h1>${escape(title)}</h1>${content}</main>
${script ? `<script nonce="${nonce}">${script}</script>` : ""}</html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store", "referrer-policy": "origin", "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      ...headers,
    },
  });
}

export function loginPage(next, failed = false) {
  return page("Sign in to T3 Code", `<p>Enter your gateway owner key. T3 Code handles pairing after sign-in.</p>
${failed ? '<p role="alert">Sign-in failed. Check the owner key and try again.</p>' : ""}
<form method="post" action="/_t3/login">
  <input type="hidden" name="next" value="${escape(next)}">
  <label for="key">Owner key</label>
  <input id="key" name="key" type="password" autocomplete="current-password" maxlength="43" required autofocus>
  <button type="submit">Sign in</button>
</form>`, failed ? 401 : 200,
  `const form = document.querySelector('form');
if (location.hash) form.action += location.hash;`);
}

const waiting = {
  off: "T3 Code is offline.",
  starting: "Boat is starting the machine or T3 Code is still getting ready.",
  stopping: "Boat is finishing a machine transition.",
  limits: "Boat does not currently report enough included capacity to resume.",
  paused: "The operator has paused this gateway.",
  "resume-unconfirmed": "The gateway has already attempted to resume this machine. Check its state in Boat before starting it there.",
  "lease-expired": "The Boat lease has expired.",
};

export function waitingPage(phase, visit = true) {
  const auto = visit && ["starting", "stopping", "off"].includes(phase);
  return page("T3 Code is unavailable", `<p>${waiting[phase] ?? "The gateway could not verify that T3 Code is ready."}</p>
<p>The Boat lease can expire while work is running. <a href="/_t3/lease">Check the lease</a>.</p>
<button type="button" id="retry">Retry</button>
<noscript><p>Reload this page to retry.</p></noscript>`, 503,
  `document.getElementById('retry').onclick = () => location.replace(location.href);
${auto ? "setTimeout(() => location.reload(), 5000);" : ""}`, { "retry-after": "5" });
}

export function leasePage(state, status = 200) {
  const ttl = state.ttlSeconds;
  const ttlText = ttl === null ? "The gateway has no current lease observation." :
    `The last observed Boat lease has about ${Math.ceil(ttl / 60)} minutes left.`;
  const held = state.holdUntil > Date.now();
  return page("Boat lease", `<p>${escape(ttlText)}${state.paused ? " The gateway is paused." : ""}</p>
${status === 409 ? '<p role="alert">Open T3 Code and wait for it to be ready before requesting a hold.</p>' : ""}
<p role="status">Boat can archive at lease expiry while T3 Code is working. Renewals depend on included capacity. Use a hold for work that sends little browser traffic.</p>
<form method="post" action="/_t3/${held ? "release" : "hold"}">
<button>${held ? "Release hold" : "Hold for up to 30 minutes"}</button></form>
<p><a href="/">Open T3 Code</a></p>
<form method="post" action="/_t3/logout"><button>Sign out of gateway</button></form>`, status);
}
