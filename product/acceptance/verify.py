"""Offline verifier for an operator's P12 receipt bundle."""

import json
import re
import sys
import time
from pathlib import Path


MAX_BYTES = 4 * 1024 * 1024
NOW_MS = time.time_ns() // 1_000_000


def historical_time(value):
    return type(value) is int and 0 < value <= NOW_MS


def trial_time(value):
    return historical_time(value)


def count(value):
    return type(value) is int and 0 <= value < 2**63


def boolean(value):
    return type(value) is bool


TIME, COUNT, BOOL = trial_time, count, boolean
HEX = re.compile(r"[0-9a-f]{64}").fullmatch
SHA = re.compile(r"[0-9a-f]{40}").fullmatch
VERSION_PATTERN = re.compile(
    r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)
WORD = re.compile(r"[a-z_]{1,32}").fullmatch


def version_pin(value):
    if not isinstance(value, str) or len(value) > 128:
        return False
    match = VERSION_PATTERN.fullmatch(value)
    if match is None:
        return False
    prerelease = match.group(1) or ""
    return all(not part.isdigit() or part == "0" or not part.startswith("0")
               for part in prerelease.split("."))


BUILD = dict(git_sha=SHA, t3_version=version_pin, artifact=HEX)
IDENTITY = dict(workspace=HEX, thread=HEX, thread_digest=HEX)
VIEW = dict(**IDENTITY, machine=HEX)
OBSERVATION = dict(start=TIME, end=TIME, route=WORD, outcome=WORD, view=VIEW)
VISIT = dict(**OBSERVATION, session=HEX, bookmark=HEX)
PERIOD = dict(id=HEX, started=historical_time)
CHECKPOINT = dict(at=TIME, machine=HEX, state=WORD, periods=[PERIOD],
                  requested=COUNT, accepted=COUNT)
EVENT = dict(seq=COUNT, digest=HEX)
STREAM = dict(server=[EVENT], received=[EVENT], session=HEX, thread=HEX,
              first=TIME, dropped=TIME, reconnected=TIME, last=TIME)
BROWSER = dict(
    direct_before=CHECKPOINT, cold_direct=OBSERVATION, direct_after=CHECKPOINT,
    before=CHECKPOINT, anonymous=dict(at=TIME, outcome=WORD), after_anonymous=CHECKPOINT,
    visits=[VISIT], after_visits=CHECKPOINT, warm_direct=OBSERVATION,
    warm_proxy=VISIT, stream=STREAM, after_stream=CHECKPOINT,
)
ACTION = dict(at=TIME, identity=HEX, outcome=WORD)
CONTROLS = dict(power=[ACTION], revoke=[ACTION], rotate=[ACTION], android=OBSERVATION)
EFFECT = dict(at=TIME, id=HEX, digest=HEX)
SCHEDULE = dict(
    armed=TIME, alarm_due=TIME, due=TIME, normal_stop=ACTION, before=CHECKPOINT, alarm=HEX,
    deliveries=[dict(at=TIME, id=HEX)], marker=HEX, marker_digest=HEX,
    effects=[EFFECT], first_client_at=TIME, reconnect=VISIT, marker_readback=HEX,
    after=CHECKPOINT,
)
DATA = dict(staged=HEX, unstaged=HEX, untracked=HEX, worktree=HEX,
            attachments=HEX, marker=HEX, last_write=HEX)
GENERATION = dict(number=COUNT, digest=HEX, verified_at=TIME)
RECOVERY = dict(
    baseline=OBSERVATION, catalog=[GENERATION], expected=DATA,
    later_write=dict(at=TIME, digest=HEX), fence=ACTION, replacement=HEX,
    clean_at=TIME, wrong=dict(start=TIME, end=TIME, digest=HEX, outcome=WORD, published=BOOL),
    restored=dict(
        number=COUNT, digest=HEX, started=TIME, ready=TIME, view=VIEW, data=DATA,
        later_write_present=BOOL, bookmark=HEX, build=BUILD,
    ),
    next_write=dict(ack_at=TIME, read_at=TIME, written=HEX, read_back=HEX),
)
CAPTURES = {
    "browser": ("provider", "controller", "client"),
    "recovery": ("provider", "source", "vault", "replacement"),
    "full": ("provider", "controller", "client", "source", "vault", "replacement"),
}
SECTIONS = {
    "browser": dict(browser=BROWSER),
    "recovery": dict(recovery=RECOVERY),
    "full": dict(browser=BROWSER, controls=CONTROLS, schedule=SCHEDULE, recovery=RECOVERY),
}


class Rejected(Exception):
    """Carries a fixed, public-safe reason code."""


def require(condition, reason):
    if not condition:
        raise Rejected(reason)


def validate(value, schema, reason, bounds=None):
    if isinstance(schema, dict):
        require(isinstance(value, dict) and value.keys() == schema.keys(), reason)
        for key, rule in schema.items():
            validate(value[key], rule, reason, bounds)
    elif isinstance(schema, list):
        require(isinstance(value, list), reason)
        for item in value:
            validate(item, schema[0], reason, bounds)
    elif schema in (HEX, SHA, WORD):
        require(isinstance(value, str) and len(value) <= 128 and schema(value), reason)
    else:
        require(schema(value), reason)
        if schema is TIME and bounds is not None:
            require(bounds[0] <= value <= bounds[1], "trial_window")


def ordered(reason, *times):
    require(all(a < b for a, b in zip(times, times[1:])), reason)


def unique(values):
    return len(set(values)) == len(values)


def observes(receipt, trial, route, reason):
    require(receipt["outcome"] == "verified", reason)
    require(receipt["route"] == route and receipt["view"] == trial["view"], reason)
    ordered(reason, receipt["start"], receipt["end"])
    if "bookmark" in receipt:
        require(receipt["bookmark"] == trial["bookmark"], reason)
    return receipt["end"] - receipt["start"]


def checkpoint(receipt, trial, state, reason):
    periods = receipt["periods"]
    require(receipt["machine"] == trial["view"]["machine"] and receipt["state"] == state, reason)
    require(receipt["accepted"] <= receipt["requested"], reason)
    require(unique([p["id"] for p in periods]), reason)
    ordered(reason, *(p["started"] for p in periods))
    require(all(p["started"] <= receipt["at"] for p in periods), reason)


def transition(before, after, count, dispatches, reason, earliest=None, latest=None):
    ordered(reason, before["at"], after["at"])
    old, new = before["periods"], after["periods"]
    require(len(new) == len(old) + count and new[:len(old)] == old, reason)
    for field in ("requested", "accepted"):
        require(after[field] - before[field] == dispatches, reason)
    if count:
        require(before["at"] < earliest <= new[-1]["started"] <= latest <= after["at"], reason)


def browser_check(trial):
    b = trial["browser"]
    reason = "browser_periods"
    before, after = b["before"], b["after_visits"]
    anon, after_anon = b["anonymous"], b["after_anonymous"]
    direct_before, direct_after = b["direct_before"], b["direct_after"]
    for receipt, state in ((before, "stopped"), (after_anon, "stopped"), (after, "running"),
                           (direct_before, "stopped"), (direct_after, "running")):
        checkpoint(receipt, trial, state, reason)
    direct = b["cold_direct"]
    direct_ms = observes(direct, trial, "direct", "cold_direct")
    ordered(reason, direct_before["at"], direct["start"], direct["end"], direct_after["at"],
            before["at"], anon["at"], after_anon["at"])
    transition(direct_before, direct_after, 1, 0, reason, direct["start"], direct["end"])
    transition(direct_after, before, 0, 0, reason)
    require(anon["outcome"] == "denied", "anonymous")
    transition(before, after_anon, 0, 0, "anonymous")

    require(len(b["visits"]) == 2, "visits")
    first, second = b["visits"]
    for visit in b["visits"]:
        observes(visit, trial, "proxy", "visits")
    require(first["session"] != second["session"], "visits")
    earliest_ready = min(first["end"], second["end"])
    last_ready = max(first["end"], second["end"])
    require(after_anon["at"] < first["start"] <= second["start"] < earliest_ready, "visits")
    ordered("visits", last_ready, after["at"])
    transition(after_anon, after, 1, 1, reason, first["start"], earliest_ready)
    cold_ms = last_ready - first["start"]
    require(cold_ms <= min(420_000, direct_ms + 10_000), "cold_timing")

    warm_direct, warm_proxy, stream = b["warm_direct"], b["warm_proxy"], b["stream"]
    warm_direct_ms = observes(warm_direct, trial, "direct", "warm")
    warm_proxy_ms = observes(warm_proxy, trial, "proxy", "warm")
    ordered("warm", after["at"], warm_direct["start"], warm_direct["end"],
            warm_proxy["start"], warm_proxy["end"], stream["first"])
    require(warm_proxy_ms <= warm_direct_ms + 500, "warm_timing")
    ordered("stream", stream["first"], stream["dropped"], stream["reconnected"], stream["last"])
    require(stream["session"] == first["session"] and stream["thread"] == trial["view"]["thread"],
            "stream")
    events = stream["server"]
    require(len(events) == 2 and stream["received"] == events, "stream")
    require(events[0]["seq"] < events[1]["seq"] and events[0]["digest"] != events[1]["digest"],
            "stream")
    final = b["after_stream"]
    checkpoint(final, trial, "running", reason)
    ordered(reason, stream["last"], final["at"])
    transition(after, final, 0, 0, reason)
    return final["at"]


def action_sequence(actions, outcomes, after, reason):
    require([action["outcome"] for action in actions] == outcomes.split(), reason)
    ordered(reason, after, *(action["at"] for action in actions))
    return [action["identity"] for action in actions]


def controls_check(trial, after):
    c = trial["controls"]
    power = action_sequence(c["power"], "busy vetoed busy", after, "power_veto")
    require(len(set(power)) == 1, "power_veto")
    revoked = action_sequence(c["revoke"], "verified revoked denied verified",
                              c["power"][-1]["at"], "revocation")
    require(revoked[:3] == [trial["browser"]["visits"][0]["session"]] * 3
            and revoked[3] != revoked[0], "revocation")
    rotated = action_sequence(c["rotate"], "verified verified retired denied verified",
                              c["revoke"][-1]["at"], "rotation")
    old, new = rotated[:2]
    require(old != new and rotated[2:] == [old, old, new], "rotation")
    android = c["android"]
    observes(android, trial, "android_direct", "android")
    ordered("android", c["rotate"][-1]["at"], android["start"])
    return android["end"]


def schedule_check(trial, after):
    s = trial["schedule"]
    before, final = s["before"], s["after"]
    reason = "schedule"
    checkpoint(before, trial, "stopped", reason)
    checkpoint(final, trial, "running", reason)
    transition(trial["browser"]["after_stream"], before, 0, 0, reason)
    stop = s["normal_stop"]
    require(stop["identity"] == before["machine"] and stop["outcome"] == "completed", "normal_stop")
    deliveries, effects = s["deliveries"], s["effects"]
    require(len(deliveries) >= 2 and all(d["id"] == s["alarm"] for d in deliveries),
            "alarm_replay")
    ordered("alarm_replay", before["at"], *(d["at"] for d in deliveries), s["first_client_at"])
    alarm_at = deliveries[0]["at"]
    require(before["at"] < s["alarm_due"] <= min(alarm_at, s["due"]), reason)
    require(len(effects) == 1, "effect_count")
    effect = effects[0]
    require(deliveries[1]["at"] < effect["at"], "alarm_replay")
    require(effect["id"] == s["marker"] and effect["digest"] == s["marker_digest"]
            and s["marker_readback"] == effect["digest"], "effect_identity")
    require(s["due"] <= effect["at"] <= s["due"] + 30_000, "scheduled_timing")
    reconnect = s["reconnect"]
    observes(reconnect, trial, "proxy", reason)
    require(s["first_client_at"] == reconnect["start"], "client_order")
    ordered("client_order", after, s["armed"], stop["at"], before["at"], alarm_at, effect["at"],
            reconnect["start"], reconnect["end"], final["at"])
    transition(before, final, 1, 1, "scheduled_periods", alarm_at, effect["at"])
    return final["at"]


def recovery_check(trial, after):
    r = trial["recovery"]
    baseline, catalog, restored = r["baseline"], r["catalog"], r["restored"]
    baseline_ms = observes(baseline, trial, "direct", "restore_baseline")
    require(len(catalog) >= 2 and all(g["number"] > 0 for g in catalog), "generation")
    for field in ("number", "verified_at"):
        ordered("generation", *(g[field] for g in catalog))
    require(unique([g["digest"] for g in catalog]), "generation")
    latest = catalog[-1]
    require(restored["number"] == latest["number"] and restored["digest"] == latest["digest"],
            "generation")

    later, wrong, new = r["later_write"], r["wrong"], r["next_write"]
    ordered("restore_order", after, baseline["start"], baseline["end"], catalog[0]["verified_at"])
    fence = r["fence"]
    ordered("restore_order", latest["verified_at"], later["at"], fence["at"], r["clean_at"],
            wrong["start"], wrong["end"], restored["started"], restored["ready"],
            new["ack_at"], new["read_at"])
    require(fence["identity"] == trial["view"]["machine"] and fence["outcome"] == "fenced",
            "fence")
    require(wrong["outcome"] == "rejected" and not wrong["published"]
            and wrong["digest"] not in [g["digest"] for g in catalog], "wrong_data")
    require(r["replacement"] != trial["view"]["machine"]
            and restored["view"] == dict(trial["view"], machine=r["replacement"])
            and restored["bookmark"] == trial["bookmark"] and restored["build"] == trial["build"],
            "replacement")
    require(restored["data"] == r["expected"], "restore_data")
    require(not restored["later_write_present"] and later["digest"] not in r["expected"].values(),
            "later_write")
    require(new["written"] == new["read_back"] and new["written"] != later["digest"]
            and new["written"] not in r["expected"].values(), "replacement_write")
    require(new["read_at"] - restored["started"] <= baseline_ms + 120_000, "restore_timing")
    if "schedule" in trial:
        require(r["expected"]["marker"] == trial["schedule"]["marker_digest"], "restore_marker")


def verify(bundle, scope, git_sha, version, synthetic):
    validate(bundle, dict(schema=COUNT, kind=WORD, scope=WORD, candidate=BUILD,
                          trials=lambda value: isinstance(value, list)),
             "bundle")
    require(bundle["schema"] == 1 and bundle["scope"] == scope, "bundle")
    require(bundle["kind"] == ("synthetic" if synthetic else "operator"), "evidence_kind")
    candidate = bundle["candidate"]
    require(candidate["git_sha"] == git_sha and candidate["t3_version"] == version, "candidate")
    require(synthetic or git_sha != "0" * 40, "candidate")
    trials = bundle["trials"]
    require(len(trials) >= (5 if scope == "full" else 1), "trial_count")

    header = dict(start=TIME, end=TIME, build=BUILD, view=VIEW, bookmark=HEX,
                  captures=dict.fromkeys(CAPTURES[scope], HEX))
    previous_end = 0
    expected_identity = None
    captures = set()
    schedule_evidence = {key: set() for key in ("marker", "marker_digest", "alarm")}
    last_checkpoint = {}
    for trial in trials:
        require(isinstance(trial, dict) and trial.keys() == header.keys() | SECTIONS[scope].keys(),
                "trial")
        validate({key: trial[key] for key in header}, header, "trial")
        start, end = trial["start"], trial["end"]
        ordered("trial_order", previous_end, start, end)
        previous_end = end
        require(trial["build"] == candidate, "candidate")
        identity = (trial["bookmark"], *(trial["view"][key] for key in IDENTITY))
        if expected_identity is None:
            expected_identity = identity
        require(identity == expected_identity, "identity")
        for digest in trial["captures"].values():
            require(digest not in captures, "capture_reuse")
            captures.add(digest)

        for section, schema in SECTIONS[scope].items():
            validate(trial[section], schema, section, (start, end))
        after = start
        if "browser" in trial:
            after = browser_check(trial)
            initial = trial["browser"]["direct_before"]
            previous = last_checkpoint.get(initial["machine"])
            if previous is not None:
                periods = previous["periods"]
                require(initial["periods"][:len(periods)] == periods, "provider_history")
                for field in ("requested", "accepted"):
                    require(initial[field] >= previous[field], "provider_history")
            final = trial["schedule"]["after"] if scope == "full" else trial["browser"]["after_stream"]
            last_checkpoint[initial["machine"]] = final
        if scope == "full":
            after = controls_check(trial, after)
            after = schedule_check(trial, after)
            schedule = trial["schedule"]
            for key, seen in schedule_evidence.items():
                require(schedule[key] not in seen, "schedule_reuse")
                seen.add(schedule[key])
        if "recovery" in trial:
            recovery_check(trial, after)


def object_from_pairs(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate_key")
    return result


def read_bundle(filename):
    path = Path(filename)
    try:
        require(path.is_file(), "input")
        with path.open("rb") as source:
            raw = source.read(MAX_BYTES + 1)
        require(len(raw) <= MAX_BYTES, "input")
        return json.loads(raw.decode("utf-8"), object_pairs_hook=object_from_pairs)
    except (OSError, ValueError, RecursionError):
        raise Rejected("input") from None


def main(args):
    synthetic = args[:1] == ["--synthetic"]
    if synthetic:
        args = args[1:]
    try:
        require(len(args) == 4, "usage")
        scope, git_sha, version, filename = args
        require(scope in SECTIONS, "usage")
        validate(git_sha, SHA, "candidate")
        validate(version, version_pin, "candidate")
        verify(read_bundle(filename), scope, git_sha, version, synthetic)
    except Rejected as failure:
        print("FAIL", failure)
        return 1
    print("SYNTHETIC_PASS" if synthetic else "RECEIPTS_MATCH", scope)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
