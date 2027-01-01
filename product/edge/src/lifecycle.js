import { boatClient, runtimeReady, validStop } from "./boat.js";
import { config, json } from "./protocol.js";

const MINUTE = 60_000;
const ACTIVE_WINDOW = 10 * MINUTE;
const VISIT_WINDOW = 60 * MINUTE;
const HOLD_WINDOW = 30 * MINUTE;
const RENEW_AHEAD = 5 * MINUTE;
const OFF_POLL_WINDOW = 7 * MINUTE;
const READY_CACHE = 5000;
const WAKE_LATE = MINUTE;
const WAKE_OBSERVE = 3 * MINUTE;
const WAKE_POLL = 10_000;
const NO_WAKE = { revision: 0, at: null, state: "idle" };
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;

// Older versions could persist a nonpositive stop. Keep the receipt as a
// dispatch fence even when it cannot be shown to the operator.
function validResume(resume) {
  return resume === null || (timestamp(resume?.at) && validStop(resume.stoppedAt) && resume.stoppedAt <= resume.at);
}

export class Installation {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.conf = config(env);
    const trial = this.conf.trialUntil !== null;
    if (!trial) this.boat = boatClient(this.conf);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY, state TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS revoked (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    const row = Array.from(this.sql.exec("SELECT state FROM installation WHERE id = 1"))[0];
    if (row) this.state = JSON.parse(row.state);
    else if (trial) this.state = { pin: this.conf.pin, paused: false };
    else this.state = {
      pin: this.conf.pin, paused: false, generation: 0, phase: "unknown",
      observedAt: null, expires: null, resume: null, extension: null, renewal: "idle",
      autoUntil: 0, activityUntil: 0, holdUntil: 0,
    };
    if (this.state.pin !== this.conf.pin) throw new Error("Installation identity changed");
    if (!row) this.save({});
  }

  save(changes) {
    const next = { ...this.state, ...changes };
    this.sql.exec("INSERT OR REPLACE INTO installation (id, state) VALUES (1, ?)", JSON.stringify(next));
    this.state = next;
  }

  valid(session) {
    return session && session.expires > Date.now() &&
      !Array.from(this.sql.exec("SELECT id FROM revoked WHERE id = ?", session.id)).length;
  }

  permitted(generation) {
    return !this.state.paused && this.state.generation === generation;
  }

  workingUntil() {
    return Math.max(this.state.activityUntil, this.state.holdUntil);
  }

  pendingWake() {
    const wake = this.state.wake;
    if (this.state.paused || !wake || wake.generation !== this.state.generation ||
        !Number.isSafeInteger(wake.revision) || wake.revision <= 0 ||
        !timestamp(wake.at) || !timestamp(wake.nextAt)) return null;
    if ((wake.state === "armed" && wake.nextAt === wake.at) ||
        (wake.state === "observing" && wake.nextAt > wake.at && wake.nextAt <= wake.at + WAKE_OBSERVE)) return wake;
    return null;
  }

  // Call with the input gate closed. The receipt binds the one physical alarm
  // to the current plan only when its exact wake or observation time is selected.
  async syncAlarm() {
    const storage = this.ctx.storage;
    const actual = await storage.getAlarm();
    if (this.state.renewAt === undefined) this.save({ renewAt: actual });
    const { renewAt, alarm } = this.state;
    const wake = this.pendingWake();
    const now = Date.now();
    const wakeAt = wake?.nextAt > now ? wake.nextAt : Infinity;
    const renewal = !this.state.paused && timestamp(renewAt) ? renewAt : Infinity;
    if (wake && wake.nextAt <= now && alarm?.at === wake.nextAt && alarm.wakeRevision === wake.revision &&
        (actual === null || actual === alarm.at) &&
        now <= wake.at + (wake.state === "armed" ? WAKE_LATE : WAKE_OBSERVE)) {
      // The confirmed alarm may be entering its handler. Avoid overwriting it.
      return actual;
    }
    const at = Math.min(renewal, wakeAt);
    if (at === Infinity) {
      if (actual !== null) await storage.deleteAlarm();
      if (alarm) this.save({ alarm: null });
      if (await storage.getAlarm() !== null) throw new Error("Alarm removal not confirmed");
      return null;
    }
    if (actual !== at) await storage.setAlarm(at);
    if (await storage.getAlarm() !== at) throw new Error("Alarm readback mismatch");
    const wakeRevision = at === wakeAt ? wake.revision : null;
    if (alarm?.at !== at || alarm.wakeRevision !== wakeRevision) this.save({ alarm: { at, wakeRevision } });
    return at;
  }

  async arm(delay = 0) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const until = Math.min(this.workingUntil(), this.state.expires ?? 0);
      if (this.state.paused || until <= now) return;
      const next = Math.min(until, Math.max(now + 1000, now + delay, this.state.expires - RENEW_AHEAD));
      const previous = this.state.renewAt === undefined ? await this.ctx.storage.getAlarm() : this.state.renewAt;
      this.save({ renewAt: previous === null ? next : Math.min(previous, next) });
      await this.syncAlarm();
    });
  }

  async markActivity(session, visit = false) {
    const now = Date.now();
    if (this.state.paused || !this.valid(session) || this.state.phase !== "ready" ||
        this.state.expires <= now) return;
    const autoUntil = visit ? Math.min(now + VISIT_WINDOW, session.expires) : this.state.autoUntil;
    const activityUntil = Math.min(now + ACTIVE_WINDOW, autoUntil, session.expires);
    if (visit || activityUntil > this.state.activityUntil + 30_000) {
      this.save({ autoUntil, activityUntil });
      await this.arm();
    }
  }

  async start(machine, canWake, generation) {
    if (!validStop(machine.stoppedAt)) return { phase: "unavailable" };
    const previous = this.state.resume;
    if (!validResume(previous)) return { phase: "resume-unconfirmed" };
    if (previous && machine.stoppedAt <= previous.stoppedAt) {
      const rejected = previous.status !== null && previous.status >= 400 && previous.status < 500;
      const waiting = !rejected && !previous.confirmedAt && Date.now() - previous.at < OFF_POLL_WINDOW;
      return { phase: waiting ? "starting" : "resume-unconfirmed" };
    }
    if (previous && !previous.confirmedAt) return { phase: "resume-unconfirmed" };
    if (!canWake?.()) return { phase: "off" };
    if (!await this.boat.capacity(true)) return { phase: "limits" };
    if (!this.permitted(generation)) return { phase: "paused" };
    if (!canWake()) return { phase: "off" };

    const intent = { stoppedAt: machine.stoppedAt, at: Date.now(), status: null, confirmedAt: null };
    if (!validStop(intent.stoppedAt, intent.at)) return { phase: "unavailable" };
    this.save({ phase: "starting", resume: intent });
    await this.ctx.storage.sync();
    const valid = validStop(intent.stoppedAt);
    if (!valid || !this.permitted(generation) || !canWake()) {
      this.save({ resume: previous });
      if (!valid) return { phase: "unavailable" };
      return { phase: this.permitted(generation) ? "off" : "paused" };
    }

    let status = null;
    try {
      status = await this.boat.resume();
    } catch {
      // A transport failure can mean Boat accepted the write.
    }
    this.save({ resume: { ...intent, status } });
    return this.observe(null, generation, false);
  }

  async renew(expires, generation) {
    const now = Date.now();
    if (this.workingUntil() <= now || expires - now > RENEW_AHEAD || expires <= now ||
        this.state.extension?.expires >= expires) return expires;
    if (!await this.boat.capacity(false).catch(() => false)) {
      if (this.permitted(generation)) this.save({ renewal: "limits" });
      return expires;
    }
    if (!this.permitted(generation) || this.workingUntil() <= Date.now() || expires <= Date.now()) return expires;
    this.save({ extension: { expires }, renewal: "unconfirmed" });
    await this.ctx.storage.sync();
    if (!this.permitted(generation) || this.workingUntil() <= Date.now() || expires <= Date.now()) return expires;
    try {
      await this.boat.extend();
    } catch {
      // The observed lease, including a later readback, decides whether the write took effect.
    }
    const observed = await this.boat.machine();
    if (!this.permitted(generation)) return expires;
    if (observed.phase !== "running" || observed.expires <= Date.now()) {
      throw new Error("Lease readback failed");
    }
    if (observed.expires > expires) this.save({ renewal: "extended" });
    return observed.expires;
  }

  async observe(canWake, generation, allowRenewal = true) {
    const machine = await this.boat.machine();
    if (!this.permitted(generation)) return { phase: "paused" };
    const now = Date.now();
    this.save({ observedAt: now, phase: machine.phase, expires: machine.expires ?? null });
    if (machine.phase === "off") return this.start(machine, canWake, generation);
    if (machine.phase !== "running") return { phase: machine.phase };
    if (machine.expires <= now) return { phase: "lease-expired" };

    const healthy = await this.boat.ready();
    if (!this.permitted(generation)) return { phase: "paused" };
    if (!healthy) return { phase: "starting" };
    let expires = machine.expires;
    if (this.state.extension && expires > this.state.extension.expires &&
        this.state.renewal === "unconfirmed") this.save({ renewal: "extended" });
    const resume = this.state.resume;
    const consistent = validResume(resume);
    if (allowRenewal && consistent) expires = await this.renew(expires, generation);
    if (!this.permitted(generation)) return { phase: "paused" };
    if (expires <= Date.now()) return { phase: "lease-expired" };

    this.save({
      phase: "ready", expires, observedAt: Date.now(),
      resume: consistent && resume && !resume.confirmedAt ? { ...resume, confirmedAt: Date.now() } : resume,
    });
    this.readyUntil = Date.now() + READY_CACHE;
    return { phase: "ready", expires };
  }

  reconcile(canWake, force = false, allowRenewal = true) {
    if (this.state.paused) return { phase: "paused" };
    if (this.inFlight) return this.inFlight;
    if (!force && this.state.phase === "ready" && this.readyUntil > Date.now() &&
        this.state.expires > Date.now()) return { phase: "ready", expires: this.state.expires };

    const generation = this.state.generation;
    const task = this.observe(canWake, generation, allowRenewal)
      .catch(() => {
        if (this.permitted(generation)) this.save({ phase: "unavailable" });
        return { phase: this.permitted(generation) ? "unavailable" : "paused" };
      })
      .then(async result => {
        if (!this.permitted(generation)) return { phase: "paused" };
        if (result.phase !== "ready") this.save({ phase: result.phase });
        await this.arm(30_000);
        return result;
      }).finally(() => { this.inFlight = null; });
    this.inFlight = task;
    this.ctx.waitUntil(task);
    return task;
  }

  status() {
    const { phase, paused, expires, observedAt, resume, renewal, holdUntil, activityUntil, autoUntil } = this.state;
    const now = Date.now();
    return {
      phase, paused, observedAt, expiresAt: expires, ttlSeconds: expires === null ? null :
        Math.max(0, Math.floor((expires - now) / 1000)),
      renewal, holdUntil, activityUntil, autoUntil, resume: validResume(resume) ? resume : null,
    };
  }

  wakeStatus(actual) {
    const wake = this.state.wake ?? NO_WAKE;
    const { alarm, paused } = this.state;
    const pending = this.pendingWake();
    let state = wake.state;
    let alarmState = null;
    if (pending) {
      if (state === "armed" && Date.now() > wake.at + WAKE_LATE) state = "missed";
      if (state === "observing" && Date.now() >= wake.at + WAKE_OBSERVE) state = "unconfirmed";
      if (actual === null) alarmState = "missing";
      else if (alarm?.at === actual && alarm.wakeRevision === wake.revision &&
          actual === wake.nextAt) alarmState = "confirmed";
      else if (alarm?.at === actual && actual === this.state.renewAt &&
          actual < wake.nextAt) alarmState = "waiting-for-renewal";
      else alarmState = "unconfirmed";
    } else if (state === "armed" || state === "observing") {
      state = "unconfirmed";
    }
    return {
      revision: wake.revision, wakeAt: timestamp(wake.at) ? new Date(wake.at).toISOString() : null,
      state, phase: wake.phase ?? null, observedAt: wake.observedAt ?? null, paused,
      alarm: { at: actual, state: alarmState },
    };
  }

  async writeWake(change) {
    const { revision, at } = change ?? {};
    if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER ||
        (at !== null && !timestamp(at))) return json({ error: "Invalid wake change" }, 400);
    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.state.wake ?? NO_WAKE;
      const status = async (code, error) => {
        const view = this.wakeStatus(await this.ctx.storage.getAlarm());
        return json(error ? { ...view, error } : view, code);
      };
      const receipt = async (program) => {
        const view = this.wakeStatus(program ? await this.syncAlarm() : await this.ctx.storage.getAlarm());
        if (view.state === "armed" && !["confirmed", "waiting-for-renewal"].includes(view.alarm.state)) {
          return json({ ...view, error: "Wake alarm not confirmed" }, 503);
        }
        return json(view);
      };
      if (current.replaces === revision && current.at === at) {
        // A lost response can be replayed. Repair a missing alarm only while its
        // original time is still in the future.
        return receipt(current.state === "cancelled" || (current.state === "armed" && at > Date.now()));
      }
      if (current.revision !== revision) return status(412, "Wake revision changed");
      if (at !== null && this.state.paused) return status(409, "Installation is paused");
      if (at !== null && at <= Date.now()) return status(400, "Wake time must be in the future");
      this.save({
        wake: {
          revision: revision + 1, replaces: revision, at, nextAt: at,
          generation: this.state.generation, state: at === null ? "cancelled" : "armed",
        },
      });
      return receipt(true);
    });
  }

  async checkWake(wake, renewal) {
    if (this.wakeChecking === wake.revision) return;
    this.wakeChecking = wake.revision;
    const observing = () => this.state.wake?.revision === wake.revision &&
      this.state.wake.state === "observing" && this.permitted(wake.generation);
    const canWake = wake.state === "armed" ? () => {
      const now = Date.now();
      return observing() && now >= wake.at && now <= wake.at + WAKE_LATE;
    } : null;
    try {
      const joined = Boolean(this.inFlight);
      let result = await this.reconcile(canWake, true, renewal);
      // The alarm may join a read-only check or one fenced by a previous pause.
      if (joined && ["off", "paused"].includes(result.phase) && canWake?.()) {
        result = await this.reconcile(canWake, true, renewal);
      }
      await this.ctx.blockConcurrencyWhile(async () => {
        if (!observing()) return;
        const now = Date.now();
        const retry = ["starting", "stopping", "unavailable", "resume-unconfirmed"].includes(result.phase);
        this.save({ wake: {
          ...this.state.wake, phase: result.phase, observedAt: now,
          state: retry ? (now < wake.at + WAKE_OBSERVE ? "observing" : "unconfirmed") : "done",
        } });
        await this.syncAlarm();
      });
    } finally {
      if (this.wakeChecking === wake.revision) this.wakeChecking = null;
    }
  }

  async alarm(info) {
    if (this.conf.trialUntil !== null) return;
    const work = await this.ctx.blockConcurrencyWhile(async () => {
      // During delivery getAlarm() is null, unless a newer alarm was already set.
      if (this.state.paused || await this.ctx.storage.getAlarm() !== null) return null;
      const { alarm, renewAt } = this.state;
      const now = Date.now();
      const due = timestamp(alarm?.at) && alarm.at <= now;
      const renewal = renewAt === undefined || (due && renewAt === alarm.at);
      const wake = this.pendingWake();
      const matches = wake && due && wake.revision === alarm.wakeRevision && wake.nextAt === alarm.at;
      let check = null;
      const dispatch = wake?.state === "armed" && now <= wake.at + WAKE_LATE && !info?.isRetry;
      const observe = wake?.state === "observing" && now < wake.at + WAKE_OBSERVE;
      if (matches && (dispatch || observe)) {
        check = wake;
        this.save({ wake: {
          ...wake, state: "observing", nextAt: Math.min(now + WAKE_POLL, wake.at + WAKE_OBSERVE),
        } });
      } else if (wake?.nextAt <= now) {
        this.save({ wake: { ...wake, state: wake.state === "armed" ? "missed" : "unconfirmed" } });
      }
      this.save({ alarm: null, ...(renewal ? { renewAt: null } : {}) });
      await this.syncAlarm();
      return { check, renewal };
    });
    if (work?.check) await this.checkWake(work.check, work.renewal);
    else if (work?.renewal && this.workingUntil() > Date.now() && this.state.expires > Date.now()) {
      await this.reconcile(null, true);
    }
  }

  trialStatus() {
    const expiresAt = this.conf.trialUntil;
    const paused = this.state.paused;
    const remaining = expiresAt - Date.now();
    return {
      mode: "trial", paused, expiresAt, ttlSeconds: Math.max(0, Math.floor(remaining / 1000)),
      phase: remaining <= 0 ? "expired" : paused ? "paused" : "active",
    };
  }

  async trial(action, session) {
    if (action === "pause" || action === "operator-status") {
      if (action === "pause" && !this.state.paused) this.save({ paused: true });
      return json(this.trialStatus());
    }
    if (["wake", "write-wake", "unpause"].includes(action)) {
      return json({ error: "Control unavailable during a fixed trial" }, 409);
    }
    if (!this.valid(session)) return json({ phase: "login" }, 401);
    let status = this.trialStatus();
    if (action === "lease") return json(status);
    if (action !== "admit" && action !== "activity") {
      return json({ error: "Trial expiry is fixed" }, 409);
    }
    if (status.phase !== "active") return json(status, 503);
    if (action === "activity") return json({ ok: true });

    const healthy = await runtimeReady(this.conf).catch(() => false);
    if (!this.valid(session)) return json({ phase: "login" }, 401);
    status = this.trialStatus();
    if (!healthy || status.phase !== "active") return json(status, 503);
    return json({ phase: "ready", expires: status.expiresAt });
  }

  async fetch(request) {
    const { action, session, visit, change } = await request.json();
    if (action === "logout" && session) {
      this.sql.exec("DELETE FROM revoked WHERE expires <= ?", Date.now());
      this.sql.exec("INSERT OR IGNORE INTO revoked (id, expires) VALUES (?, ?)", session.id, session.expires);
      return json({ ok: true });
    }
    if (this.conf.trialUntil !== null) return this.trial(action, session);
    if (action === "operator-status") return json(this.status());
    if (action === "wake") return json(this.wakeStatus(await this.ctx.storage.getAlarm()));
    if (action === "write-wake") return this.writeWake(change);
    if (action === "pause" || action === "unpause") {
      const paused = action === "pause";
      return this.ctx.blockConcurrencyWhile(async () => {
        if (paused !== this.state.paused) {
          const wake = this.state.wake;
          this.save({
            paused, generation: this.state.generation + 1, autoUntil: 0, activityUntil: 0, holdUntil: 0,
            ...(paused && ["armed", "observing"].includes(wake?.state) ? { wake: {
              ...wake, revision: wake.revision + 1, replaces: null, state: "disarmed",
            } } : {}),
          });
          this.readyUntil = 0;
        }
        if (paused) {
          this.save({ renewAt: null });
          await this.syncAlarm();
        }
        return json(this.status());
      });
    }
    if (!this.valid(session)) return json({ phase: "login" }, 401);
    if (action === "lease") return json(this.status());
    if (action === "release") {
      this.save({ holdUntil: 0 });
      return json(this.status());
    }
    if (action === "hold") {
      if (this.state.paused || this.state.phase !== "ready" || this.state.expires <= Date.now()) {
        return json(this.status(), 409);
      }
      this.save({ holdUntil: Math.min(Date.now() + HOLD_WINDOW, session.expires) });
      await this.arm();
      return json(this.status());
    }
    if (this.state.paused) return json({ phase: "paused" }, 503);
    if (action === "activity") {
      await this.markActivity(session);
      return json({ ok: true });
    }
    if (action !== "admit") return json({ phase: "unavailable" }, 404);

    const generation = this.state.generation;
    const result = await this.reconcile(visit ? () => this.valid(session) : null);
    if (result.phase === "ready") await this.markActivity(session, visit);
    if (!this.valid(session)) return json({ phase: "login" }, 401);
    if (!this.permitted(generation)) return json({ phase: "paused" }, 503);
    if (result.phase === "ready" && result.expires <= Date.now()) return json({ phase: "lease-expired" }, 503);
    return json(result, result.phase === "ready" ? 200 : 503);
  }
}
