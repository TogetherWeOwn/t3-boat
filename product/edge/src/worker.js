import { Installation } from "./lifecycle.js";
import { leasePage, loginPage, waitingPage } from "./pages.js";
import { boundedText, config, json, matchesSecret, newSession, readSession, sessionCookie } from "./protocol.js";
import { isUpgrade, proxy } from "./proxy.js";

export { Installation };

const CONTROL = "/_t3/";
const MAX_RETURN = 16_384;
const UNAVAILABLE = { error: "T3 Code is unavailable" };

function matchesRoute(path, pattern) {
  for (let layer = 0; layer < 8; layer++) {
    const normalized = new URL("https://control.invalid" + path.replaceAll("\\", "/")).pathname;
    if (pattern.test(normalized)) return true;
    const decoded = path.replace(/%([a-f0-9]{2})/gi, (_, bytes) => String.fromCharCode(parseInt(bytes, 16)));
    if (decoded === path) return false;
    path = decoded;
  }
  return true;
}

function controls(path) {
  return matchesRoute(path, /^\/+_t3(?:\/|$)/i);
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

function appDocument(request, path) {
  // Stock T3 0.1.18 service prefixes (packages/shared/src/devProxy.ts).
  return navigation(request) && !matchesRoute(path, /^\/+(?:api|oauth|\.well-known|ws|mcp)(?:\/|$)/i);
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

async function wakeRequest(request, call) {
  const { method, headers } = request;
  if (isUpgrade(request) || !["GET", "PUT", "DELETE"].includes(method)) {
    return methodNotAllowed("GET, PUT, DELETE");
  }
  if (method === "GET") return call("wake");

  const match = /^"(0|[1-9]\d{0,15})"$/.exec(headers.get("if-match") ?? "");
  const revision = Number(match?.[1]);
  if (!Number.isSafeInteger(revision) || revision >= Number.MAX_SAFE_INTEGER) {
    return json({ error: 'Supply the current wake revision in If-Match, for example "0"' }, 428);
  }
  let at = null;
  try {
    const body = await boundedText(request, 32);
    if (method === "PUT") {
      if (!/^text\/plain(?:\s*;|$)/i.test(headers.get("content-type") ?? "") ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(body)) {
        throw new Error("Invalid UTC instant");
      }
      at = Date.parse(body);
      if (new Date(at).toISOString() !== (body.length === 20 ? body.replace("Z", ".000Z") : body)) {
        throw new Error("Invalid UTC instant");
      }
    } else if (body !== "") {
      throw new Error("Unexpected body");
    }
  } catch {
    return json({ error: "PUT requires an exact UTC instant in text/plain. DELETE requires an empty body." }, 400);
  }
  return call("write-wake", null, false, { revision, at });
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
  const call = (action, session = null, visit = false, change) => {
    const stub = env.INSTALLATION.get(env.INSTALLATION.idFromName("installation"));
    return stub.fetch("https://installation.invalid/", {
      method: "POST",
      body: JSON.stringify({ action, session, visit, change }),
    });
  };

  if (path === CONTROL + "login" && !isUpgrade(request)) return login(request, conf);
  const operator = new Map([
    [CONTROL + "operator/status", ["operator-status", "GET"]],
    [CONTROL + "operator/pause", ["pause", "POST"]],
    [CONTROL + "operator/unpause", ["unpause", "POST"]],
    [CONTROL + "operator/wake", ["wake"]],
  ]).get(path);
  if (operator) {
    const key = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!await matchesSecret(conf, key, conf.operatorKey)) return json({ error: "Unauthorized" }, 401);
    if (operator[0] === "wake") return conf.trialUntil === null ? wakeRequest(request, call) : call("wake");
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
    if (conf.trialUntil !== null && action !== "lease") return response;
    if (action !== "lease" && response.ok) return redirect(CONTROL + "lease");
    return leasePage(await response.json(), response.status);
  }

  if (!session) return unauthorized();
  const document = appDocument(request, path);
  const visit = document && !["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site"));
  const admission = await call("admit", session, visit);
  if (admission.status === 401) return unauthorized();
  const result = await admission.json();
  if (!admission.ok && result.mode === "trial") {
    return document ? leasePage(result, 503) : json(UNAVAILABLE, 503);
  }
  const { phase, expires } = result;
  if (!admission.ok) return document ? waitingPage(phase, visit) : json(UNAVAILABLE, 503, { "retry-after": "5" });
  return proxy(request, url, conf, expires, session.expires, async () => (await call("activity", session)).ok);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return appDocument(request, new URL(request.url).pathname) ?
        waitingPage("unavailable") : json(UNAVAILABLE, 503, { "retry-after": "5" });
    }
  },
};
