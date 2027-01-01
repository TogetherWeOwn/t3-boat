"""Fixture model for a future consent hook and a subset of timed scheduling."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Timer:
    state: str
    deadline_ms: int | None = None


@dataclass(frozen=True)
class Snapshot:
    generation: int | None
    jobs: tuple[str, ...] | None
    workflows: tuple[str, ...] | None
    terminals: tuple[str, ...] | None
    timers: tuple[Timer, ...] | None


@dataclass(frozen=True)
class Alarm:
    generation: int
    deadline_ms: int | None  # None is an acknowledged cancellation.


def stop_veto(snapshot, *, now_ms, lead_ms, consent_generation=None, alarm=None):
    """Return a veto reason, or None under the hypothetical atomic contract."""
    for domain, states, settled in (
        ("jobs", snapshot.jobs, {"succeeded", "failed", "cancelled"}),
        ("workflows", snapshot.workflows, {"completed", "failed", "cancelled"}),
        ("terminals", snapshot.terminals, {"closed", "exited"}),
    ):
        if states is None or any(state not in settled for state in states):
            return domain

    if snapshot.timers is None:
        return "timers"
    deadlines = []
    for timer in snapshot.timers:
        if timer.state == "scheduled" and type(timer.deadline_ms) is int:
            deadlines.append(timer.deadline_ms)
        elif timer.state not in {"completed", "cancelled"} or timer.deadline_ms is not None:
            return "timers"
    next_deadline = min(deadlines, default=None)
    if next_deadline is not None and next_deadline <= now_ms + lead_ms:
        return "deadline too close"
    if snapshot.generation is None or consent_generation != snapshot.generation:
        return "no current atomic consent"
    if alarm != Alarm(snapshot.generation, next_deadline):
        return "alarm unconfirmed"
    return None


FIXED_GRACE_MS = 600_000
DAY_MS = 86_400_000


def poll_slot(kind, due_ms, now_ms, *, interval_ms=None, previous=None, gate="passed"):
    """Return (outcome, selected slot, next deadline) for a synthetic UTC poll.

    The fixed-time fixture uses the same slot every UTC day. The interval
    fixture takes an already validated period. Neither executes a routine.
    """
    if due_ms is None or now_ms < due_ms:
        return "waiting", None, due_ms

    slot = due_ms
    next_due = None
    if kind == "fixed":
        slot = now_ms - (now_ms - due_ms) % DAY_MS
        next_due = slot + DAY_MS
        if now_ms - slot > FIXED_GRACE_MS:
            return "missed", None, next_due
    elif kind == "interval":
        next_due = now_ms + interval_ms - (now_ms - due_ms) % interval_ms
    elif kind != "once":
        raise ValueError(f"unsupported fixture schedule: {kind}")

    if kind != "once" and previous in {"queued", "awaiting", "held", "unread-steer"}:
        return "previous unfinished", slot, next_due
    if gate != "passed":
        return ("gate skipped" if gate == "nonzero" else "gate failed"), slot, next_due
    return "dispatch", slot, next_due
