import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_COOKIE, TOKEN, VERSION } from "../../edge/src/protocol.js";

export function check(ok) {
  if (!ok) throw new Error();
}

const checkout = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const privateMode = (stat, mode) => stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;

function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && privateMode(stat, 0o600) && stat.size <= 32768);
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(readFileSync(fd)));
  } finally {
    closeSync(fd);
  }
}

export function input(mode, path) {
  const directory = dirname(resolve(path));
  check(realpathSync(path) === resolve(path) && relative(checkout, resolve(path)).startsWith("../") &&
    privateMode(lstatSync(directory), 0o700));
  const config = read(path);
  const fields = ["origin"];
  if (mode !== "anonymous") fields.push("environmentId", "title");
  if (mode === "pair") fields.push("ownerKey", "links");
  check(Object.keys(config).length === fields.length && fields.every(key => Object.hasOwn(config, key)));
  const { origin, environmentId, title, ownerKey, links } = config;
  const url = new URL(origin);
  check(url.protocol === "https:" && url.origin === origin && !url.port &&
    /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(url.hostname) && /[a-z]/.test(url.hostname.split(".").at(-1)) &&
    !/(^|\.)boat\.dev$/.test(url.hostname));
  if (mode === "anonymous") return config;
  check(typeof environmentId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(environmentId) &&
    typeof title === "string" && title.trim() === title && title.length && !/[\x00-\x1f]/.test(title));
  if (mode === "pair") {
    const prefix = origin + "/pair#token=";
    check(typeof ownerKey === "string" && TOKEN.test(ownerKey) && Array.isArray(links) &&
      links.length === 2 && links[0] !== links[1] && links.every(link =>
        typeof link === "string" && link.startsWith(prefix) && /^[A-Za-z0-9_-]{12}$/.test(link.slice(prefix.length))));
  }
  const pin = createHash("sha256").update(JSON.stringify([origin, environmentId, VERSION, title])).digest("hex");
  return { ...config, pin, state: join(directory, "profiles.json") };
}

// Retain just the two host-only sessions per browser. Never restore cookie
// attributes, URLs or browser preferences from disk.
export function sessions(cookies, hostname) {
  const selected = [SESSION_COOKIE, /^t3_session_3773_[a-f0-9]{12}$/].map(pattern => {
    const found = cookies.filter(c => typeof c.name === "string" &&
      (typeof pattern === "string" ? c.name === pattern : pattern.test(c.name)));
    check(found.length === 1);
    const { name, value, expires, domain, secure, httpOnly, path, sameSite } = found[0];
    check(typeof value === "string" && /^[a-zA-Z0-9._-]+$/.test(value) &&
      Number.isFinite(expires) && expires * 1000 > Date.now());
    if (hostname) check(domain === hostname && secure && httpOnly && path === "/" && sameSite === "Lax");
    return { name, value, expires };
  });
  return selected;
}

export function distinct(profiles) {
  check(profiles.length === 2 && profiles[0].every((cookie, i) => cookie.value !== profiles[1][i].value));
}

export function restore({ state, pin }) {
  const saved = read(state);
  check(saved.pin === pin && typeof saved.thread === "string" && saved.thread.length > 0);
  const profiles = saved.profiles.map(cookies => sessions(cookies));
  distinct(profiles);
  return { profiles, thread: saved.thread };
}

// Reserve before consuming either one-time link. Publish both profiles together.
export function reserve({ state, pin }) {
  const pending = state + ".pending";
  const fd = openSync(pending, "wx", 0o600);
  return {
    available() { check(!lstatSync(state, { throwIfNoEntry: false })); },
    save(thread, profiles) {
      writeFileSync(fd, JSON.stringify({ pin, thread, profiles }));
      linkSync(pending, state);
    },
    close() { closeSync(fd); unlinkSync(pending); },
  };
}
