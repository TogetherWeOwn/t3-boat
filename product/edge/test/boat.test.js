import assert from "node:assert/strict";
import { test } from "node:test";
import { included, inspectMachine } from "../src/boat.js";

const conf = {
  machineId: "expected",
  boatOrigin: "https://expected-8787.on.boat.dev",
  size: "small",
};
const now = Date.parse("2026-03-01T00:00:00Z");
const base = {
  id: "expected", subdomain: "expected", type: "small", team: null, access: "owner",
  billingMultiplier: 0.5, snapshotAvailable: true, stoppedAt: "2026-02-28T00:00:00Z",
};

test("Boat machine readback recognizes only the pinned personal machine and known states", () => {
  const inspect = sandbox => inspectMachine({ ok: true, sandbox }, conf);
  const archived = { ...base, state: "archived" };
  assert.deepEqual(inspect(archived), { phase: "off", stoppedAt: Date.parse(base.stoppedAt) });
  for (const changes of [
    { id: "different" }, { subdomain: "different" }, { type: "default" }, { team: undefined },
    { team: { id: "team" } }, { teamId: "team" }, { teamRole: "owner" }, { visibility: "private" },
    { access: "viewer" }, { billingMultiplier: 0 }, { billingMultiplier: 2 },
    { snapshotAvailable: false }, { dataExpiredAt: base.stoppedAt }, { state: "unknown" },
    { stoppedAt: "2026-02-30T00:00:00Z" }, { stoppedAt: "yesterday" }, { stop: {} },
  ]) assert.equal(inspect({ ...archived, ...changes }), null, JSON.stringify(changes));

  assert.deepEqual(inspect({ ...base, state: "stopping", stop: { status: "pending" } }), { phase: "stopping" });
  assert.deepEqual(inspect({ ...base, state: "cloning" }), { phase: "starting" });
  const stopped = { ...base, state: "stopped", archiveAfter: null, stop: { status: "completed" } };
  assert.equal(inspect(stopped).phase, "off");
  for (const machine of [archived, stopped, { ...base, state: "running", archiveAfter: "2026-03-01T00:30:00Z" },
    { ...base, state: "cloning" }, { ...base, state: "archiving" }]) {
    for (const access of [null, undefined, "viewer", "", true]) {
      assert.equal(inspect({ ...machine, access }), null, machine.state);
    }
  }
  assert.equal(inspect({ ...stopped, stop: { status: "failed" } }), null);
  assert.equal(inspect({ ...stopped, archiveAfter: base.stoppedAt }), null);
  assert.deepEqual(inspect({ ...base, state: "idle", archiveAfter: "2026-03-01T00:30:00+00:00" }),
    { phase: "running", expires: now + 30 * 60_000 });
  assert.equal(inspect({ ...base, state: "idle", archiveAfter: "2026-03-01T00:00:00" }), null);
});

test("personal limits require explicit free capacity and enforce all start and time margins", () => {
  const allowance = {
    ok: true, activeSandboxes: 0, maxActiveSandboxes: 1, canStart: true, keepGoing: { enabled: false },
    subscriptionRemainingSeconds: 1200, planIncluded: { vmHoursRemaining: 2, periodEnd: "2026-03-01T01:00:00Z" },
    nextStartDollars: 0, starts: { minute: { remaining: 3 }, hour: { remaining: 3 }, day: { remaining: 3 } },
  };
  assert.equal(included(allowance, now, true), true);
  assert.equal(included(allowance, now, false), true);
  for (const changes of [
    { ok: false }, { keepGoing: null }, { keepGoing: { enabled: true } }, { keepGoing: { enabled: "false" } },
    { subscriptionRemainingSeconds: 1199 }, { subscriptionRemainingSeconds: "1200" },
    { teamId: "team" }, { linearSeats: 2 }, { nextSeat: {} },
    { planIncluded: { ...allowance.planIncluded, vmHoursRemaining: 0.3 } },
    { planIncluded: { ...allowance.planIncluded, periodEnd: "2026-03-01T00:20:00Z" } },
  ]) {
    assert.equal(included({ ...allowance, ...changes }, now, true), false, JSON.stringify(changes));
    assert.equal(included({ ...allowance, ...changes }, now, false), false, JSON.stringify(changes));
  }
  for (const changes of [
    { nextStartDollars: null }, { nextStartDollars: 0.01 }, { canStart: false },
    { activeSandboxes: 1 }, { maxActiveSandboxes: "1" }, { activeSandboxes: -1 }, { starts: {} },
    ...["minute", "hour", "day"].map(window => ({
      starts: { ...allowance.starts, [window]: { remaining: 2 } },
    })),
  ]) assert.equal(included({ ...allowance, ...changes }, now, true), false, JSON.stringify(changes));

  assert.equal(included({ ...allowance, canStart: false, starts: {}, nextStartDollars: 2 }, now, false), true);
});
