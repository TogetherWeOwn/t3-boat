import { cookieName, cookieParts, matchesSecret, privateHeaders, SESSION_COOKIE } from "./protocol.js";

const HOP = new Set([
  "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade",
  "forwarded", "via", "host", "true-client-ip", "x-real-ip", "cdn-loop",
]);

function reservedHeader(name) {
  return HOP.has(name) || /^(?:cf-|x-forwarded-|x-t3-boat-|proxy-|x-boat-)/.test(name);
}

function privateCookie(name) {
  return name === "_port_auth" || name === SESSION_COOKIE.toLowerCase();
}

function nominated(headers) {
  return new Set((headers.get("connection") ?? "").toLowerCase().split(",").map(value => value.trim()));
}

export function isUpgrade(request) {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

async function requestHeaders(request, conf) {
  const headers = new Headers();
  const upgrade = isUpgrade(request);
  const connection = nominated(request.headers);
  for (const [name, value] of request.headers) {
    if (name === "cookie" || name === "origin") continue;
    if (upgrade && name.startsWith("sec-websocket-") && name !== "sec-websocket-extensions") {
      headers.set(name, value);
    } else if (!reservedHeader(name) && !connection.has(name) && !name.startsWith("sec-websocket-")) {
      headers.set(name, value);
    }
  }
  const supplied = /^Bearer (\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  if (supplied && (supplied === conf.apiKey || await matchesSecret(conf, supplied, conf.runtimeToken) ||
      await matchesSecret(conf, supplied, conf.sessionKey) || await matchesSecret(conf, supplied, conf.operatorKey) ||
      await matchesSecret(conf, supplied, conf.ownerKey) ||
      /^v1\.\d{10}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(supplied))) {
    headers.delete("authorization");
  }
  const { cookie, "X-T3-Boat-Runtime": runtime } = privateHeaders(conf);
  const cookies = cookieParts(request.headers).filter(part => !privateCookie(cookieName(part)));
  cookies.push(cookie);
  headers.set("cookie", cookies.join("; "));
  headers.set("X-T3-Boat-Runtime", runtime);
  headers.set("X-Forwarded-Proto", "https");
  if (request.headers.has("origin")) headers.set("origin", conf.boatOrigin);
  if (upgrade) headers.set("upgrade", "websocket");
  return headers;
}

function safeLocation(value, target, conf) {
  const location = new URL(value, target);
  if (location.username || location.password ||
      ![conf.publicOrigin, conf.boatOrigin, "http://127.0.0.1:3773", "http://localhost:3773"]
        .includes(location.origin)) throw new Error("Unrecognized redirect");
  return conf.publicOrigin + location.pathname + location.search + location.hash;
}

function responseHeaders(response, target, conf) {
  const headers = new Headers();
  const connection = nominated(response.headers);
  const privateValues = [
    conf.apiKey, conf.portAuth, conf.runtimeToken, conf.ownerKey, conf.operatorKey, conf.sessionKey,
    new URL(conf.boatOrigin).hostname,
  ];
  const privateValue = value => privateValues.some(secret => secret !== undefined && value.includes(secret));
  for (const [name, value] of response.headers) {
    if (reservedHeader(name) || connection.has(name) ||
        ["set-cookie", "location", "refresh", "sec-websocket-extensions", "sec-websocket-accept"].includes(name) ||
        privateValue(value)) continue;
    headers.append(name, value);
  }

  const location = response.headers.get("location");
  if (location !== null) {
    const safe = safeLocation(location, target, conf);
    if (privateValue(decodeURIComponent(safe))) throw new Error("Private redirect");
    headers.set("location", safe);
  }

  for (const cookie of response.headers.getSetCookie()) {
    const [pair, ...attributes] = cookie.split(";");
    if (privateCookie(cookieName(pair))) continue;
    const domains = attributes.filter(value => /^\s*domain(?:\s*=|\s*$)/i.test(value));
    const domain = domains[0]?.split("=")[1]?.trim().toLowerCase().replace(/^\./, "");
    if (domains.length > 1 || (domains.length && ![
      target.hostname, new URL(conf.publicOrigin).hostname, "localhost", "127.0.0.1",
    ].includes(domain))) continue;
    const safe = [pair, ...attributes.filter(value => !domains.includes(value))].join(";");
    if (!privateValue(safe)) headers.append("set-cookie", safe);
  }
  headers.set("cache-control", "no-store");
  if (!headers.has("referrer-policy")) headers.set("referrer-policy", "same-origin");
  return headers;
}

function relay(upstream, headers, cutoff, activity, trial) {
  const [client, edge] = Object.values(new WebSocketPair());
  let closed = false;
  const timer = trial ? setTimeout(() => close(1008), cutoff - Date.now()) : null;
  let lastActivity = Date.now();
  let checking;
  function close(code = 1011, reason = "") {
    if (closed) return;
    closed = true;
    if (timer !== null) clearTimeout(timer);
    const allowed = code === 1000 || (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
      (code >= 3000 && code <= 4999);
    for (const socket of [edge, upstream]) {
      try { socket.close(allowed ? code : 1011, allowed ? reason : ""); } catch {}
    }
  }
  for (const [source, destination] of [[edge, upstream], [upstream, edge]]) {
    source.binaryType = "arraybuffer";
    source.addEventListener("message", event => {
      if (closed) return;
      const now = Date.now();
      if (now >= cutoff) return close(1008);
      const send = () => {
        if (closed) return;
        if (Date.now() >= cutoff) return close(1008);
        try { destination.send(event.data); } catch { close(); }
      };
      if (trial || source === edge) {
        if (!checking && (trial || now - lastActivity >= 30_000)) {
          lastActivity = now;
          checking = activity().finally(() => { checking = null; });
        }
        if (checking) {
          void checking.then(ok => { if (ok) send(); else close(1008); }).catch(() => close());
          return;
        }
      }
      send();
    });
    source.addEventListener("close", event => close(event.code, event.reason));
    source.addEventListener("error", () => close());
    source.accept();
  }
  return new Response(null, { status: 101, headers, webSocket: client });
}

export async function proxy(request, url, conf, expires, sessionExpires, activity) {
  const target = new URL(conf.boatOrigin);
  target.pathname = url.pathname;
  target.search = url.search;
  const outbound = await requestHeaders(request, conf);
  const trial = conf.trialUntil !== null;
  const cutoff = trial ? Math.min(conf.trialUntil, sessionExpires) : sessionExpires;
  const remaining = cutoff - Date.now();
  if (trial && remaining <= 0) throw new Error("Trial access expired");
  const controller = trial ? new AbortController() : null;
  const timer = trial ? setTimeout(() => controller.abort(), remaining) : null;
  let response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers: outbound,
      body: request.body,
      redirect: "manual",
      cache: "no-store",
      signal: controller?.signal,
    });
  } catch (error) {
    if (trial) clearTimeout(timer);
    throw error;
  }
  try {
    if (trial && Date.now() >= cutoff) throw new Error("Trial access expired");
    const headers = responseHeaders(response, target, conf);
    const ttl = Math.max(0, Math.floor((expires - Date.now()) / 1000));
    headers.set("x-t3-boat-ttl-seconds", String(ttl));
    if (ttl <= 300) headers.set("x-t3-boat-lease-warning", trial ? "Trial access expires soon" : "Boat lease expires soon");
    if (response.status === 101 && response.webSocket && isUpgrade(request)) {
      // Hand the deadline to the relay so an upstream abort can't race its policy close.
      if (trial) clearTimeout(timer);
      return relay(response.webSocket, headers, cutoff, activity, trial);
    }
    let body = response.body;
    if (trial && body) {
      // Aborting fetch alone doesn't stop a body already handed to the client.
      const { readable, writable } = new TransformStream();
      void body.pipeTo(writable, { signal: controller.signal, preventAbort: true })
        .catch(error => controller.signal.aborted ? writable.close() : writable.abort(error))
        .finally(() => clearTimeout(timer))
        .catch(() => {}); // The client may already have disconnected.
      body = readable;
    } else if (trial) {
      clearTimeout(timer);
    }
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    if (trial) clearTimeout(timer);
    void response.body?.cancel().catch(() => {});
    if (response.webSocket) {
      try {
        response.webSocket.accept();
        response.webSocket.close(1011);
      } catch {}
    }
    throw error;
  }
}
