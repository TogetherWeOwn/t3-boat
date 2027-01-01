import { boundedText, privateHeaders, TTL_SECONDS, VERSION } from "./protocol.js";

const MARGIN_SECONDS = TTL_SECONDS + 300;
const API = "https://boat.dev/api/v1";

function timestamp(value) {
  const match = typeof value === "string" &&
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return NaN;
  const day = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return NaN;
  return Date.parse(value);
}

export function validStop(stoppedAt, now = Date.now()) {
  return Number.isSafeInteger(stoppedAt) && stoppedAt > 0 && stoppedAt <= now;
}

export function inspectMachine(body, conf, now = Date.now()) {
  const s = body?.sandbox;
  if (body?.ok !== true || !s || s.id !== conf.machineId || s.team !== null ||
      s.teamId != null || s.teamRole != null || s.visibility != null ||
      s.access !== "owner" ||
      `https://${s.subdomain}-8787.on.boat.dev` !== conf.boatOrigin ||
      typeof s.subdomain !== "string" || s.type !== conf.size ||
      !Number.isFinite(s.billingMultiplier) || s.billingMultiplier <= 0 ||
      s.billingMultiplier > 1 || s.dataExpiredAt != null ||
      typeof s.snapshotAvailable !== "boolean") return null;

  const stop = s.stop?.status;
  if (["pending", "failing"].includes(stop) || s.state === "archiving") return { phase: "stopping" };
  if (s.stop != null && !["completed", "failed", "superseded"].includes(stop)) return null;

  if (s.state === "archived" ||
      (s.state === "stopped" && stop === "completed" && s.archiveAfter == null)) {
    const stoppedAt = timestamp(s.stoppedAt);
    if (s.snapshotAvailable && validStop(stoppedAt, now)) return { phase: "off", stoppedAt };
    return null;
  }
  if (["provisioning", "provisioned", "init", "cloning"].includes(s.state)) return { phase: "starting" };
  if (["ready", "idle", "running"].includes(s.state)) {
    const expires = timestamp(s.archiveAfter);
    if (Number.isFinite(expires)) return { phase: "running", expires };
  }
  return null;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function included(limits, now, starting) {
  const keep = limits?.keepGoing;
  if (limits?.ok !== true || limits.team != null || limits.teamId != null ||
      limits.teamRole != null || (limits.linearSeats != null && limits.linearSeats !== 0) ||
      limits.nextSeat != null || typeof keep !== "object" || Array.isArray(keep) ||
      keep?.enabled !== false || (keep.mode != null && keep.mode !== "fail") ||
      (limits.subscriptionRemainingSeconds != null &&
       (!count(limits.subscriptionRemainingSeconds) || limits.subscriptionRemainingSeconds < MARGIN_SECONDS)) ||
      !Number.isFinite(limits.planIncluded?.vmHoursRemaining) ||
      limits.planIncluded.vmHoursRemaining * 3600 < MARGIN_SECONDS ||
      !(timestamp(limits.planIncluded.periodEnd) > now + MARGIN_SECONDS * 1000)) return false;

  if (!starting) return true;
  return limits.canStart === true && count(limits.activeSandboxes) &&
    count(limits.maxActiveSandboxes) && limits.activeSandboxes < limits.maxActiveSandboxes &&
    limits.nextStartDollars === 0 && ["minute", "hour", "day"].every(window => {
      const remaining = limits.starts?.[window]?.remaining;
      return count(remaining) && remaining >= 3;
    });
}

async function boat(conf, path, method = "GET", data) {
  const response = await fetch(API + path, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: {
      authorization: `Bearer ${conf.apiKey}`,
      accept: "application/json",
      ...(data ? { "content-type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (method === "GET" && response.status === 200) {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Unexpected Boat response");
    }
    return JSON.parse(await boundedText(response, 256 * 1024));
  }
  const status = response.status;
  void response.body?.cancel().catch(() => {});
  if (method === "GET") throw new Error("Boat read failed");
  return status;
}

export function boatClient(conf) {
  const sandboxPath = `/sandboxes/${conf.machineId}`;
  return {
    async machine() {
      const machine = inspectMachine(await boat(conf, sandboxPath), conf);
      if (!machine) throw new Error("Unrecognized machine");
      return machine;
    },
    async capacity(starting) {
      return included(await boat(conf, "/limits"), Date.now(), starting);
    },
    resume() {
      return boat(conf, sandboxPath + "/resume", "POST", { ttlSeconds: TTL_SECONDS });
    },
    extend() {
      return boat(conf, sandboxPath, "PATCH", { ttlSeconds: TTL_SECONDS, extendOnly: true });
    },
    ready: () => runtimeReady(conf),
  };
}

export async function runtimeReady(conf) {
  const timeout = conf.trialUntil === null ? 3000 : Math.min(3000, conf.trialUntil - Date.now());
  if (timeout <= 0) return false;
  const response = await fetch(conf.boatOrigin + "/_t3/ready", {
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
    headers: { ...privateHeaders(conf), accept: "application/json" },
  });
  if (response.status !== 200 ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    void response.body?.cancel().catch(() => {});
    if ([502, 503, 504].includes(response.status)) return false;
    throw new Error("Unrecognized runtime response");
  }
  const result = JSON.parse(await boundedText(response, 1024));
  if (result?.ok !== true || result.environmentId !== conf.environmentId ||
      result.version !== VERSION || Object.keys(result).length !== 3) {
    throw new Error("Runtime identity or version mismatch");
  }
  return true;
}
