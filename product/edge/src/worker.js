import { Installation } from "./lifecycle.js";
import { leasePage, loginPage, waitingPage } from "./pages.js";
import { boundedText, config, json, matchesSecret, newSession, readSession, sessionCookie } from "./protocol.js";
import { isUpgrade, proxy } from "./proxy.js";

export { Installation };

const CONTROL = "/_t3/";
const MAX_RETURN = 16_384;
const UNAVAILABLE = { error: "T3 Code is unavailable" };

function controls(path) {
  for (let layer = 0; layer < 8; layer++) {
    const normalized = new URL("https://control.invalid" + path.replaceAll("\\", "/")).pathname;
    if (/^\/+_t3(?:\/|$)/i.test(normalized)) return true;
    const decoded = path.replace(/%([a-f0-9]{2})/gi, (_, bytes) => String.fromCharCode(parseInt(bytes, 16)));
    if (decoded === path) return false;
    path = decoded;
  }
  return true;
}

function returnTo(value, origin) {
  if (typeof value !== "string" || value.length > MAX_RETURN || !value.startsWith("/") ||
      value.startsWith("//") || /[\\\u0000-\u0020\u007f]/.test(value)) return "/";
  const url = new URL(value, origin);
  if (url.origin !== origin || url.pathname.startsWith("//") ||
      (controls(url.pathname) && url.pathname !== CONTROL + "lease")) return "/";
  return url.pathname + url.search;
}

function navigation(request) {
  if (request.method !== "GET" || isUpgrade(request)) return false;
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  const acceptsHtml = (request.headers.get("accept") ?? "").split(",")
    .some(value => /^\s*text\/html\s*(?:;|$)/i.test(value));
  return acceptsHtml && (mode === null || mode === "navigate") && (dest === null || dest === "document");
}

function sameOrigin(request, conf) {
  return request.headers.get("origin") === conf.publicOrigin;
}

function allowedOrigin(request, conf) {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === conf.publicOrigin;
  const site = request.headers.get("sec-fetch-site");
  if (site !== "cross-site" && site !== "same-site") return true;
  return !isUpgrade(request) && ["GET", "HEAD", "OPTIONS"].includes(request.method);
}

function redirect(location, cookie) {
  const headers = {
    location, "cache-control": "no-store", "referrer-policy": "no-referrer",
    ...(cookie ? { "set-cookie": cookie } : {}),
  };
  return new Response(null, { status: 303, headers });
}

function methodNotAllowed(allow) {
  return json({ error: "Method not allowed" }, 405, { allow });
}

async function login(request, conf) {
  if (request.method === "GET") return loginPage("/");
  if (request.method !== "POST") return methodNotAllowed("GET, POST");
  if (!sameOrigin(request, conf)) return json({ error: "Forbidden" }, 403);
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return json({ error: "Invalid form" }, 400);
  }
  let form;
  try {
    form = new URLSearchParams(await boundedText(request, 3 * MAX_RETURN + 1024));
  } catch {
    return json({ error: "Invalid form" }, 400);
  }
  const next = returnTo(form.get("next"), conf.publicOrigin);
  if (form.getAll("key").length !== 1 || form.getAll("next").length > 1 ||
      !await matchesSecret(conf, form.get("key"), conf.ownerKey)) return loginPage(next, true);
  return redirect(next, await newSession(conf));
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (url.protocol !== "https:" || url.origin !== env.PUBLIC_ORIGIN) {
    return json({ error: "Not found" }, 404);
  }
  if (path === CONTROL + "status") {
    return request.method === "GET" ? json({ ok: true }) : methodNotAllowed("GET");
  }

  const conf = config(env);
  const call = (action, session = null, visit = false) => {
    const stub = env.INSTALLATION.get(env.INSTALLATION.idFromName("installation"));
    return stub.fetch("https://installation.invalid/", {
      method: "POST",
      body: JSON.stringify({ action, session, visit }),
    });
  };

  if (path === CONTROL + "login" && !isUpgrade(request)) return login(request, conf);
  const operator = new Map([
    [CONTROL + "operator/status", ["operator-status", "GET"]],
    [CONTROL + "operator/pause", ["pause", "POST"]],
    [CONTROL + "operator/unpause", ["unpause", "POST"]],
  ]).get(path);
  if (operator) {
    const key = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!await matchesSecret(conf, key, conf.operatorKey)) return json({ error: "Unauthorized" }, 401);
    if (isUpgrade(request) || request.method !== operator[1]) return methodNotAllowed(operator[1]);
    return call(operator[0]);
  }

  if (!allowedOrigin(request, conf)) return json({ error: "Forbidden" }, 403);
  const session = await readSession(conf, request.headers);
  const next = returnTo(path + url.search, conf.publicOrigin);
  const unauthorized = () => navigation(request) || path === CONTROL + "lease" && request.method === "GET" ?
    loginPage(next) : json({ error: "Unauthorized" }, 401);
  if (controls(path)) {
    const ownerControl = new Map([
      [CONTROL + "logout", ["logout", "POST"]],
      [CONTROL + "lease", ["lease", "GET"]],
      [CONTROL + "hold", ["hold", "POST"]],
      [CONTROL + "release", ["release", "POST"]],
    ]).get(path);
    if (!ownerControl || isUpgrade(request)) return json({ error: "Not found" }, 404);
    const [action, method] = ownerControl;
    if (request.method !== method) return methodNotAllowed(method);
    if (method === "POST" && !sameOrigin(request, conf)) return json({ error: "Forbidden" }, 403);
    if (action === "logout") {
      if (session && !(await call(action, session)).ok) return json(UNAVAILABLE, 503);
      return redirect(CONTROL + "login", sessionCookie("", 0));
    }
    if (!session) return unauthorized();
    const response = await call(action, session);
    if (response.status === 401) return unauthorized();
    if (action !== "lease" && response.ok) return redirect(CONTROL + "lease");
    return leasePage(await response.json(), response.status);
  }

  if (!session) return unauthorized();
  const document = navigation(request);
  const visit = document && !["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site"));
  const admission = await call("admit", session, visit);
  if (admission.status === 401) return unauthorized();
  const { phase, expires } = await admission.json();
  if (!admission.ok) return document ? waitingPage(phase, visit) : json(UNAVAILABLE, 503, { "retry-after": "5" });
  return proxy(request, url, conf, expires, session.expires, async () => (await call("activity", session)).ok);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return navigation(request) ? waitingPage("unavailable") : json(UNAVAILABLE, 503, { "retry-after": "5" });
    }
  },
};
