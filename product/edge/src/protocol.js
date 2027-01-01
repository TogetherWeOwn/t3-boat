export const SESSION_COOKIE = "__Host-t3-boat";
export const VERSION = "0.1.18";
export const TTL_SECONDS = 900;
export const TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BOAT_HOST = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?-8787\.on\.boat\.dev$/;
const TRIAL_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}workers\.dev$/;
const encoder = new TextEncoder();

function trialDeadline(env, hostname) {
  if (!("BOAT_TRIAL_UNTIL" in env)) return null;
  const value = env.BOAT_TRIAL_UNTIL;
  const until = typeof value === "string" ? Date.parse(value) : NaN;
  if ("BOAT_API_KEY" in env || !TRIAL_HOST.test(hostname) ||
      !Number.isFinite(until) || value.length !== 24 || new Date(until).toISOString() !== value ||
      until > Date.now() + 30 * 60_000) {
    throw new Error("Invalid trial configuration");
  }
  // Expired installations still support maintenance and logout.
  return until;
}

export function config(env) {
  const {
    PUBLIC_ORIGIN: publicOrigin, BOAT_ORIGIN: boatOrigin, BOAT_MACHINE_ID: machineId,
    BOAT_MACHINE_SIZE: size, ENVIRONMENT_ID: environmentId, BOAT_API_KEY: apiKey,
    BOAT_PORT_AUTH: portAuth, RUNTIME_TOKEN: runtimeToken, OWNER_KEY: ownerKey,
    SESSION_KEY: sessionKey, OPERATOR_KEY: operatorKey,
  } = env;
  const publicUrl = new URL(publicOrigin);
  const trialUntil = trialDeadline(env, publicUrl.hostname);
  if (![boatOrigin, machineId, environmentId, portAuth, ownerKey, sessionKey, operatorKey, runtimeToken]
        .every(value => typeof value === "string") ||
      publicUrl.protocol !== "https:" || publicOrigin !== publicUrl.origin ||
      publicUrl.port || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(publicUrl.hostname) ||
      !/[a-z]/.test(publicUrl.hostname.split(".").at(-1)) ||
      /(?:^|\.)boat\.dev$/.test(publicUrl.hostname) ||
      !BOAT_HOST.test(boatOrigin) || !ID.test(machineId ?? "") || !ID.test(environmentId ?? "") ||
      !["small", "default"].includes(size) ||
      ![ownerKey, sessionKey, operatorKey, runtimeToken].every(value => TOKEN.test(value ?? "")) ||
      new Set([ownerKey, sessionKey, operatorKey, runtimeToken]).size !== 4 ||
      (trialUntil === null && (typeof apiKey !== "string" || !/^[!-~]{1,2048}$/.test(apiKey))) ||
      !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/.test(portAuth ?? "")) {
    throw new Error("Invalid installation configuration");
  }
  const identity = [publicOrigin, boatOrigin, machineId, size, environmentId];
  if (trialUntil !== null) identity.push("trial", env.BOAT_TRIAL_UNTIL);
  return {
    publicOrigin, boatOrigin, machineId, size, environmentId, apiKey, portAuth,
    runtimeToken, ownerKey, sessionKey, operatorKey, trialUntil, pin: JSON.stringify(identity),
  };
}

export function json(value, status = 200, headers = {}) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

export async function boundedText(message, limit) {
  const length = message.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    void message.body?.cancel().catch(() => {});
    throw new Error("Body exceeds limit");
  }
  if (!message.body) return "";
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let result = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return result + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Body exceeds limit");
      result += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function toBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-")
    .replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

function hmac(key) {
  return crypto.subtle.importKey("raw", fromBase64(key), { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
}

export async function matchesSecret(conf, supplied, expected) {
  if (!TOKEN.test(supplied ?? "")) return false;
  const key = await hmac(conf.sessionKey);
  const proof = await crypto.subtle.sign("HMAC", key, encoder.encode(supplied));
  return crypto.subtle.verify("HMAC", key, proof, encoder.encode(expected));
}

const SESSION_SECONDS = 12 * 60 * 60;

export function sessionCookie(value, maxAge = SESSION_SECONDS) {
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function sessionPayload(conf, claims) {
  const identity = conf.trialUntil === null ? conf.publicOrigin : conf.pin;
  return encoder.encode(`t3-boat-session\n${identity}\n${conf.ownerKey}\n${claims}`);
}

export async function newSession(conf) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const claims = `v1.${expires}.${toBase64(crypto.getRandomValues(new Uint8Array(16)))}`;
  const proof = await crypto.subtle.sign("HMAC", await hmac(conf.sessionKey), sessionPayload(conf, claims));
  return sessionCookie(`${claims}.${toBase64(proof)}`);
}

export function cookieParts(headers) {
  return (headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(Boolean);
}

export function cookieName(part) {
  return part.split("=", 1)[0].trim().toLowerCase();
}

export async function readSession(conf, headers) {
  const cookies = cookieParts(headers).filter(part => cookieName(part) === SESSION_COOKIE.toLowerCase());
  if (cookies.length !== 1) return null;
  const value = cookies[0].slice(cookies[0].indexOf("=") + 1);
  const match = /^(v1\.(\d{10})\.([A-Za-z0-9_-]{22}))\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match || !TOKEN.test(match[4])) return null;
  const [, claims, expiry, id, proof] = match;
  const expires = Number(expiry) * 1000;
  const now = Date.now();
  if (expires <= now || expires > now + SESSION_SECONDS * 1000) return null;
  const valid = await crypto.subtle.verify("HMAC", await hmac(conf.sessionKey), fromBase64(proof),
    sessionPayload(conf, claims));
  return valid ? { id, expires } : null;
}

export function privateHeaders(conf) {
  return {
    cookie: `_port_auth=${conf.portAuth}`,
    "X-T3-Boat-Runtime": conf.runtimeToken,
  };
}
