import { boatClient } from "./boat.js";
import { config, json } from "./protocol.js";

const MINUTE = 60_000;
const ACTIVE_WINDOW = 10 * MINUTE;
const VISIT_WINDOW = 60 * MINUTE;
const HOLD_WINDOW = 30 * MINUTE;
const RENEW_AHEAD = 5 * MINUTE;
const OFF_POLL_WINDOW = 7 * MINUTE;
const READY_CACHE = 5000;

export class Installation {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.conf = config(env);
    this.boat = boatClient(this.conf);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY, state TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS revoked (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    const row = Array.from(this.sql.exec("SELECT state FROM installation WHERE id = 1"))[0];
    this.state = row ? JSON.parse(row.state) : {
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

  async arm(delay = 0) {
    const now = Date.now();
    const until = Math.min(this.workingUntil(), this.state.expires ?? 0);
    if (this.state.paused || until <= now) return;
    const next = Math.min(until, Math.max(now + 1000, now + delay, this.state.expires - RENEW_AHEAD));
    const previous = await this.ctx.storage.getAlarm();
    if (!this.state.paused && (previous === null || previous > next + 1000)) {
      await this.ctx.storage.setAlarm(next);
    }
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

  async start(machine, session, generation) {
    if (machine.stoppedAt > Date.now()) return { phase: "unavailable" };
    const previous = this.state.resume;
    if (previous && machine.stoppedAt <= previous.stoppedAt) {
      const rejected = previous.status !== null && previous.status >= 400 && previous.status < 500;
      const waiting = !rejected && !previous.confirmedAt && Date.now() - previous.at < OFF_POLL_WINDOW;
      return { phase: waiting ? "starting" : "resume-unconfirmed" };
    }
    if (previous && !previous.confirmedAt) return { phase: "resume-unconfirmed" };
    if (!session || !this.valid(session)) return { phase: "off" };
    if (!await this.boat.capacity(true)) return { phase: "limits" };
    if (!this.permitted(generation) || !this.valid(session)) return { phase: "paused" };

    const intent = { stoppedAt: machine.stoppedAt, at: Date.now(), status: null, confirmedAt: null };
    this.save({ phase: "starting", resume: intent });
    await this.ctx.storage.sync();
    if (!this.permitted(generation) || !this.valid(session)) {
      this.save({ resume: previous });
      return { phase: "paused" };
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

  async observe(wakeSession, generation, allowRenewal = true) {
    const machine = await this.boat.machine();
    if (!this.permitted(generation)) return { phase: "paused" };
    const now = Date.now();
    this.save({ observedAt: now, phase: machine.phase, expires: machine.expires ?? null });
    if (machine.phase === "off") return this.start(machine, wakeSession, generation);
    if (machine.phase !== "running") return { phase: machine.phase };
    if (machine.expires <= now) return { phase: "lease-expired" };

    const healthy = await this.boat.ready();
    if (!this.permitted(generation)) return { phase: "paused" };
    if (!healthy) return { phase: "starting" };
    let expires = machine.expires;
    if (this.state.extension && expires > this.state.extension.expires &&
        this.state.renewal === "unconfirmed") this.save({ renewal: "extended" });
    if (allowRenewal) expires = await this.renew(expires, generation);
    if (!this.permitted(generation)) return { phase: "paused" };
    if (expires <= Date.now()) return { phase: "lease-expired" };

    const resume = this.state.resume;
    this.save({
      phase: "ready", expires, observedAt: Date.now(),
      resume: resume && !resume.confirmedAt ? { ...resume, confirmedAt: Date.now() } : resume,
    });
    this.readyUntil = Date.now() + READY_CACHE;
    return { phase: "ready", expires };
  }

  reconcile(wakeSession, force = false) {
    if (this.state.paused) return { phase: "paused" };
    if (this.inFlight) return this.inFlight;
    if (!force && this.state.phase === "ready" && this.readyUntil > Date.now() &&
        this.state.expires > Date.now()) return { phase: "ready", expires: this.state.expires };

    const generation = this.state.generation;
    const task = this.observe(wakeSession, generation)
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
      renewal, holdUntil, activityUntil, autoUntil, resume,
    };
  }

  async alarm() {
    if (!this.state.paused && this.workingUntil() > Date.now() && this.state.expires > Date.now()) {
      await this.reconcile(null, true);
    }
  }

  async fetch(request) {
    const { action, session, visit } = await request.json();
    if (action === "operator-status") return json(this.status());
    if (action === "pause" || action === "unpause") {
      const paused = action === "pause";
      if (paused !== this.state.paused) {
        this.save({ paused, generation: this.state.generation + 1, autoUntil: 0, activityUntil: 0, holdUntil: 0 });
        this.readyUntil = 0;
      }
      if (paused) await this.ctx.storage.deleteAlarm();
      return json(this.status());
    }
    if (action === "logout" && session) {
      this.sql.exec("DELETE FROM revoked WHERE expires <= ?", Date.now());
      this.sql.exec("INSERT OR IGNORE INTO revoked (id, expires) VALUES (?, ?)", session.id, session.expires);
      return json({ ok: true });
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
    const result = await this.reconcile(visit ? session : null);
    if (result.phase === "ready") await this.markActivity(session, visit);
    if (!this.valid(session)) return json({ phase: "login" }, 401);
    if (!this.permitted(generation)) return json({ phase: "paused" }, 503);
    if (result.phase === "ready" && result.expires <= Date.now()) return json({ phase: "lease-expired" }, 503);
    return json(result, result.phase === "ready" ? 200 : 503);
  }
}
