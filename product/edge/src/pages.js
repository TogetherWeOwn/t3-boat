function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function page(title, content, status = 200, script = "", headers = {}) {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  :root {
    color-scheme: light dark;
    font: 1rem/1.55 system-ui, sans-serif;
    --paper: #f8f6f1;
    --field: #fffdfa;
    --ink: #232b29;
    --muted: #4e5e58;
    --rule: #a9b5ad;
    --accent: #006258;
    --on-accent: #fffdfa;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #141c1a;
      --field: #1b2622;
      --ink: #f1f3eb;
      --muted: #bac9c1;
      --rule: #667a71;
      --accent: #83dccc;
      --on-accent: #10211c;
    }
  }
  * { box-sizing: border-box }
  body { margin: 0; background: var(--paper); color: var(--ink) }
  main {
    width: min(31rem, calc(100% - 2.5rem));
    margin: clamp(2rem, 11vh, 7rem) auto 3rem;
  }
  header {
    display: flex;
    align-items: center;
    gap: .65rem;
    padding-bottom: .85rem;
    border-bottom: 1px solid var(--rule);
    font-size: .875rem;
    font-weight: 650;
    letter-spacing: .035em;
  }
  header svg { color: var(--accent); flex: none }
  h1 {
    font-size: clamp(1.75rem, 6vw, 2.45rem);
    line-height: 1.12;
    letter-spacing: -.035em;
    margin: 1.35rem 0 .75rem;
  }
  p { margin: 0 0 .85rem }
  .note { color: var(--muted) }
  .notice {
    border-inline-start: 2px solid var(--accent);
    padding-inline-start: .8rem;
    margin-block: 1rem;
    font-weight: 550;
  }
  .notice:empty { margin: 0 }
  label { display: block; font-weight: 650; margin-bottom: .35rem }
  input, button { font: inherit }
  input:not([type="hidden"]) {
    width: 100%;
    min-height: 2.75rem;
    margin-bottom: .85rem;
    padding: .5rem .75rem;
    color: var(--ink);
    background: var(--field);
    border: 1px solid var(--muted);
    border-radius: .35rem;
  }
  button, .action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 2.75rem;
    max-width: 100%;
    padding: .45rem .85rem;
    border: 1px solid var(--accent);
    border-radius: .35rem;
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 650;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
  }
  [hidden] { display: none }
  a { color: var(--accent); text-underline-offset: .2em }
  .secondary { background: transparent; color: var(--accent) }
  button:hover, .action:hover { text-decoration: underline; text-underline-offset: .2em }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem; margin-top: 1.25rem }
  footer { margin-top: 1.5rem; border-top: 1px solid var(--rule); padding-top: 1rem }
</style>
</head>
<body>
<main>
<header>
  <svg width="26" height="24" viewBox="0 0 26 24" fill="none" stroke="currentColor"
       stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 14h20l-4 5H7l-4-5Zm6 0V9h7l3 5M12 9V5m0 0h5M4 22h18"/>
  </svg>
  <span>T3 Code on Boat</span>
</header>
<h1>${escape(title)}</h1>
${content}
</main>
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>`, {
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
<p class="note" id="key-help">Use the owner key from your gateway setup.</p>
${failed ? '<p class="notice" id="key-error" role="alert">Sign-in failed. Check the owner key and try again.</p>' : ""}
<form method="post" action="/_t3/login">
  <input type="hidden" name="next" value="${escape(next)}">
  <label for="key">Owner key</label>
  <input id="key" name="key" type="password" autocomplete="current-password" maxlength="43"
         aria-describedby="${failed ? "key-error key-help" : "key-help"}" required autofocus${failed ? ' aria-invalid="true"' : ""}>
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

const retryHelp = {
  limits: "Try again after capacity is available in Boat.",
  paused: "Try again after the gateway is unpaused.",
  "resume-unconfirmed": "Once the machine is running in Boat, try again here.",
  "lease-expired": "Check the machine in Boat before trying again.",
};

const retryDelay = 5_000;
const retryWindow = 7 * 60_000;

export function waitingPage(phase, visit = true) {
  const auto = visit && ["starting", "stopping", "off"].includes(phase);
  const reason = Object.hasOwn(waiting, phase) ? waiting[phase] : "The gateway could not verify that T3 Code is ready.";
  const help = Object.hasOwn(retryHelp, phase) ? retryHelp[phase] : "Select Retry to check again.";
  return page("T3 Code is unavailable", `<p>${reason}</p>
${auto ? '<p class="notice" id="retry-status" role="status"></p>' : `<p class="note">${help}</p>`}
<p class="note">The Boat lease can expire while work is running.</p>
<div class="actions">
  <button type="button" id="retry" hidden>Retry</button>
  <a class="action secondary" href="/_t3/lease">Check the lease</a>
</div>
<noscript><p>Reload this page to retry.</p></noscript>`, 503,
  `const retry = document.getElementById('retry');
const retryStatus = document.getElementById('retry-status');
const retryWindow = ${retryWindow};
const retryDelay = ${retryDelay};
let deadline = 0;
let timer;

retry.hidden = false;
retry.onclick = () => {
  clearTimeout(timer);
  try {
    if (Date.now() >= deadline) history.replaceState(null, '');
  } finally {
    location.reload();
  }
};

if (retryStatus) {
  // History state keeps the deadline across reloads of this entry, including slow requests.
  deadline = history.state?.t3RetryDeadline;
  if (!Number.isFinite(deadline)) {
    deadline = Date.now() + retryWindow;
    try {
      history.replaceState({ t3RetryDeadline: deadline }, '');
    } catch {
      deadline = 0;
    }
  }

  function checkAgain() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      retryStatus.textContent = 'Automatic retries have stopped. Select Retry to check again.';
    } else {
      retryStatus.textContent = 'This page checks again every few seconds for up to 7 minutes.';
      timer = setTimeout(() => {
        if (Date.now() < deadline) location.reload();
        else checkAgain();
      }, Math.min(retryDelay, remaining));
    }
  }

  checkAgain();
  addEventListener('pagehide', () => clearTimeout(timer));
  addEventListener('pageshow', event => { if (event.persisted) checkAgain(); });
}`, { "retry-after": String(retryDelay / 1000) });
}

function trialPage(state, status) {
  const until = new Date(state.expiresAt).toISOString();
  const ended = state.phase === "expired" || state.paused;
  const message = state.phase === "expired" ? "This trial has expired." :
    state.paused ? "The operator has permanently paused this trial." :
    status === 503 ? "The gateway could not verify that T3 Code is ready." : "";
  return page("Fixed bookmark trial", `<p>Access ends at <time datetime="${until}">${until}</time>.</p>
${message ? `<p class="notice">${message}</p>` : ""}
<p class="note">This gateway cannot start the machine or extend its running time. The host may go offline earlier.</p>
${ended || status === 503 ? "" : '<a class="action" href="/">Open T3 Code</a>'}
${!ended && status === 503 ? "<p>Reload this page to check again.</p>" : ""}
<footer>
  <form method="post" action="/_t3/logout"><button class="secondary" type="submit">Sign out of gateway</button></form>
</footer>`, status);
}

export function leasePage(state, status = 200) {
  if (state.mode === "trial") return trialPage(state, status);
  const ttl = state.ttlSeconds;
  const minutes = Math.ceil(ttl / 60);
  const ttlText = ttl === null ? "The gateway has no current lease observation." :
    `The last observed Boat lease has about ${minutes} ${minutes === 1 ? "minute" : "minutes"} left.`;
  const holdMinutes = Math.ceil((state.holdUntil - Date.now()) / 60_000);
  const held = holdMinutes > 0;
  const expiry = ttl === 0 ? "The Boat lease has expired." :
    ttl > 0 && ttl <= 300 ? "The Boat lease expires soon." : "";
  return page("Boat lease", `<p>${escape(ttlText)}${state.paused ? " The gateway is paused." : ""}</p>
${expiry ? `<p class="notice">${expiry}</p>` : ""}
${status === 409 ? `<p class="notice" role="alert">Open T3 Code and wait for it to be ready before requesting a hold.${state.paused ? " The gateway must be unpaused first." : ""}</p>` : ""}
<p class="note">Boat can archive at lease expiry while T3 Code is working. Renewals depend on included capacity. Use a hold for work that sends little browser traffic.</p>
<p>${held ? `Hold active for about ${holdMinutes} ${holdMinutes === 1 ? "minute" : "minutes"}.` : "No active hold."}</p>
<div class="actions">
  <a class="action" href="/">Open T3 Code</a>
  <form method="post" action="/_t3/${held ? "release" : "hold"}">
    <button class="secondary" type="submit">${held ? "Release hold" : "Hold for up to 30 minutes"}</button>
  </form>
</div>
<footer>
  <form method="post" action="/_t3/logout"><button class="secondary" type="submit">Sign out of gateway</button></form>
</footer>`, status);
}
