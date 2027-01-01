"""Public synthetic tests. Every assertion runs the real verifier CLI."""

from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


VERIFY = Path(__file__).with_name("verify.py")
SHA = "0" * 40
VERSION = "1.2.3"
EPOCH = 1735689600000


def digest(label):
    return sha256(label.encode("ascii")).hexdigest()


BUILD = dict(git_sha=SHA, t3_version=VERSION, artifact=digest("synthetic release"))
IDENTITY = {key: digest(key) for key in ("workspace", "thread", "thread_digest")}
BOOKMARK = digest("bookmark")


def browser_receipts(t, label, machine, observe, direct_extra=0, proxy_extra=0):
    def checkpoint(at, state, periods, resumes):
        return dict(at=t(at), machine=machine, state=state, periods=periods,
                    requested=20 + resumes, accepted=19 + resumes)

    def visit(start, end, session):
        return dict(**observe(start, end, "proxy"), session=label(session), bookmark=BOOKMARK)

    direct_stop = 5200 + direct_extra
    proxy_stop = 13500 + direct_extra + proxy_extra
    history = [dict(id=label("earlier-period"), started=t(-5000))]
    direct = history + [dict(id=label("direct-period"), started=t(120))]
    proxy = direct + [dict(id=label("browser-period"), started=t(6100 + direct_extra))]
    direct_shift = direct_extra
    warm_shift = direct_extra + proxy_extra
    events = [dict(seq=9, digest=label("frame-a")), dict(seq=11, digest=label("frame-b"))]
    return dict(
        direct_before=checkpoint(10, "stopped", history, 0),
        cold_direct=observe(100, 5100 + direct_shift, "direct"),
        direct_after=checkpoint(direct_stop, "running", direct, 0),
        before=checkpoint(5300 + direct_shift, "stopped", direct, 0),
        anonymous=dict(at=t(5400 + direct_shift), outcome="denied"),
        after_anonymous=checkpoint(5500 + direct_shift, "stopped", direct, 0),
        visits=[
            visit(6000 + direct_shift, 13000 + warm_shift, "session-a"),
            visit(6020 + direct_shift, 13200 + warm_shift, "session-b"),
        ],
        after_visits=checkpoint(proxy_stop, "running", proxy, 1),
        warm_direct=observe(14000 + warm_shift, 14500 + warm_shift, "direct"),
        warm_proxy=visit(15000 + warm_shift, 16000 + warm_shift, "session-warm"),
        stream=dict(server=events, received=deepcopy(events), session=label("session-a"),
                    thread=IDENTITY["thread"], first=t(16100 + warm_shift),
                    dropped=t(16200 + warm_shift), reconnected=t(16300 + warm_shift),
                    last=t(16400 + warm_shift)),
        after_stream=checkpoint(17000 + warm_shift, "running", proxy, 1),
    )


def trial(number, scope, direct_extra=0, proxy_extra=0):
    def t(offset):
        return EPOCH + number * 1_000_000 + offset

    def label(value):
        return digest(f"synthetic {number} {value}")

    view = dict(**IDENTITY, machine=label("machine"))

    def observe(start, end, route):
        return dict(start=t(start), end=t(end), route=route, outcome="verified", view=view.copy())

    def action(at, identity, outcome):
        return dict(at=t(at), identity=label(identity), outcome=outcome)

    captures = {
        "browser": ("provider", "controller", "client"),
        "recovery": ("provider", "source", "vault", "replacement"),
        "full": ("provider", "controller", "client", "source", "vault", "replacement"),
    }
    receipt = dict(start=t(0), end=t(900000), build=BUILD.copy(), view=view, bookmark=BOOKMARK,
                   captures={name: label("capture " + name) for name in captures[scope]})
    if scope in ("browser", "full"):
        receipt["browser"] = browser_receipts(t, label, view["machine"], observe,
                                              direct_extra, proxy_extra)
    if scope == "full":
        receipt["controls"] = dict(
            power=[action(17100 + i, "work", result)
                   for i, result in enumerate(("busy", "vetoed", "busy"))],
            revoke=[action(17200, "session-a", "verified"), action(17300, "session-a", "revoked"),
                    action(17400, "session-a", "denied"), action(17500, "session-new", "verified")],
            rotate=[action(17600, "old-key", "verified"), action(17700, "new-key", "verified"),
                    action(17800, "old-key", "retired"), action(17900, "old-key", "denied"),
                    action(18000, "new-key", "verified")],
            android=observe(18500, 19000, "android_direct"),
        )
        running = receipt["browser"]["after_stream"]
        after = dict(running, at=t(82000), requested=22, accepted=21,
                     periods=running["periods"] + [dict(id=label("alarm-period"), started=t(31000))])
        receipt["schedule"] = dict(
            armed=t(20000), alarm_due=t(30000), due=t(40000),
            normal_stop=action(20500, "machine", "completed"),
            before=dict(running, at=t(21000), state="stopped"), alarm=label("alarm"),
            deliveries=[dict(at=t(at), id=label("alarm")) for at in (30001, 32000)],
            marker=label("marker id"), marker_digest=label("marker data"),
            effects=[dict(at=t(50000), id=label("marker id"), digest=label("marker data"))],
            first_client_at=t(80000),
            reconnect=dict(**observe(80000, 81000, "proxy"),
                           session=label("session-reconnect"), bookmark=BOOKMARK),
            marker_readback=label("marker data"), after=after,
        )
    if scope in ("recovery", "full"):
        expected = {key: label(key) for key in (
            "staged", "unstaged", "untracked", "worktree", "attachments", "last_write",
        )}
        expected["marker"] = label("marker data")
        receipt["recovery"] = dict(
            baseline=observe(90000, 100000, "direct"),
            catalog=[dict(number=gen, digest=label(f"vault-{gen}"), verified_at=t(at))
                     for gen, at in ((4, 110000), (5, 120000))],
            expected=expected, later_write=dict(at=t(130000), digest=label("lost write")),
            fence=action(140000, "machine", "fenced"), replacement=label("new machine"),
            clean_at=t(150000),
            wrong=dict(start=t(160000), end=t(170000), digest=label("wrong artifact"),
                       outcome="rejected", published=False),
            restored=dict(
                number=5, digest=label("vault-5"), started=t(180000), ready=t(200000),
                view=dict(view, machine=label("new machine")), data=expected.copy(),
                later_write_present=False, bookmark=BOOKMARK, build=BUILD.copy(),
            ),
            next_write=dict(ack_at=t(201000), read_at=t(202000), written=label("new write"),
                            read_back=label("new write")),
        )
    return receipt


def bundle(scope="full", **timings):
    size = 5 if scope == "full" else 1
    return dict(schema=1, kind="synthetic", scope=scope, candidate=BUILD.copy(),
                trials=[trial(n, scope, **timings) for n in range(size)])


class AcceptanceTests(unittest.TestCase):
    def run_cli(self, value, scope="full", fail=None, synthetic=True, sha=SHA, version=VERSION):
        with tempfile.TemporaryDirectory() as folder:
            filename = Path(folder) / "private-path-MUST-NOT-LEAK.json"
            if isinstance(value, bytes):
                filename.write_bytes(value)
            elif value is not None:
                filename.write_text(json.dumps(value), encoding="utf-8")
            args = [sys.executable, "-B", str(VERIFY)]
            if synthetic:
                args.append("--synthetic")
            result = subprocess.run(
                [*args, scope, sha, version, str(filename)], capture_output=True, text=True,
                timeout=10,
            )
        expected = f"FAIL {fail}" if fail else f"SYNTHETIC_PASS {scope}"
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (int(fail is not None), expected + "\n", ""))

    def test_scopes_and_evidence_modes(self):
        for scope in ("browser", "recovery", "full"):
            with self.subTest(scope=scope):
                self.run_cli(bundle(scope), scope)
        self.run_cli(bundle("browser"), fail="bundle")
        self.run_cli(bundle(), "browser", fail="bundle")
        receipts = bundle()
        self.run_cli(receipts, synthetic=False, fail="evidence_kind")
        receipts["kind"] = "operator"
        self.run_cli(receipts, synthetic=False, fail="candidate")
        self.run_cli(receipts, fail="evidence_kind")

    def test_operator_mode_checks_observations(self):
        receipts = bundle()
        sha = "1" * 40
        receipts["kind"] = "operator"
        receipts["candidate"]["git_sha"] = sha
        for item in receipts["trials"]:
            item["build"]["git_sha"] = sha
            item["recovery"]["restored"]["build"]["git_sha"] = sha
        receipts["trials"][4]["controls"]["android"]["outcome"] = "unverified"
        self.run_cli(receipts, synthetic=False, sha=sha, fail="android")

    def test_input_and_output_safety(self):
        for value, reason in [
            (None, "input"), (b"{", "input"), (b"\xff", "input"),
            (b" " * (4 * 1024 * 1024 + 1), "input"),
            (b'{"private-key-MUST-NOT-LEAK":1,"private-key-MUST-NOT-LEAK":2}', "duplicate_key"),
        ]:
            with self.subTest(reason=reason):
                self.run_cli(value, fail=reason)
        self.run_cli(bundle(), scope="https://MUST-NOT-LEAK.invalid", fail="usage")
        self.run_cli(bundle(), sha="x" * 40, fail="candidate")
        self.run_cli(bundle(), version="latest-MUST-NOT-LEAK", fail="candidate")
        self.run_cli(bundle(), version="1.2.3-00", fail="candidate")

    def test_pins_and_trial_count(self):
        self.run_cli(bundle(), version="1.2.4", fail="candidate")
        self.run_cli(bundle(), sha="1" * 40, fail="candidate")
        receipts = bundle()
        receipts["trials"].pop()
        self.run_cli(receipts, fail="trial_count")
        receipts = bundle()
        receipts["trials"][2]["build"]["artifact"] = digest("other build")
        self.run_cli(receipts, fail="candidate")

    def test_trial_order_and_provenance(self):
        for reason, mutation in [
            ("trial_order", lambda b: b["trials"].reverse()),
            ("identity", lambda b: b["trials"][3].update(bookmark=digest("other bookmark"))),
            ("capture_reuse", lambda b: b["trials"][4]["captures"].update(b["trials"][0]["captures"])),
            ("trial_window", lambda b: b["trials"][4]["browser"]["stream"].update(last=EPOCH)),
        ]:
            receipts = bundle()
            mutation(receipts)
            with self.subTest(reason=reason):
                self.run_cli(receipts, fail=reason)

    def test_missing_and_skipped_checks(self):
        cases = [
            ("trial", lambda r: r.pop("schedule")),
            ("recovery", lambda r: r["recovery"]["expected"].pop("attachments")),
            ("controls", lambda r: r["controls"].pop("android")),
            ("android", lambda r: r["controls"]["android"].update(outcome="unverified")),
            ("visits", lambda r: r["browser"]["visits"][1].update(outcome="skipped")),
            ("visits", lambda r: r["browser"]["visits"][1]["view"].update(thread=digest("other"))),
        ]
        for reason, mutation in cases:
            receipts = bundle()
            mutation(receipts["trials"][2])
            with self.subTest(reason=reason):
                self.run_cli(receipts, fail=reason)

    def test_periods_and_counters(self):
        cases = [
            ("anonymous", lambda b: b["after_anonymous"].update(requested=21)),
            ("browser_periods", lambda b: b["after_visits"]["periods"].reverse()),
            ("browser_periods", lambda b: b["after_visits"].update(accepted=19)),
            ("browser_periods", lambda b: b["after_visits"].update(requested=22)),
            ("browser_periods", lambda b: b["after_visits"]["periods"][-1].update(started=EPOCH + 5999)),
            ("browser_periods", lambda b: b["after_stream"].update(requested=22, accepted=21)),
        ]
        for reason, mutation in cases:
            receipts = bundle("browser")
            mutation(receipts["trials"][0]["browser"])
            with self.subTest(reason=reason):
                self.run_cli(receipts, "browser", fail=reason)

    def test_same_machine_provider_history_across_trials(self):
        receipts = bundle("browser")
        previous = receipts["trials"][0]["browser"]["after_stream"]
        second = trial(1, "browser")
        second["view"]["machine"] = previous["machine"]
        b = second["browser"]
        for field in ("cold_direct", "warm_direct", "warm_proxy"):
            b[field]["view"]["machine"] = previous["machine"]
        for visit in b["visits"]:
            visit["view"]["machine"] = previous["machine"]
        for field in ("direct_before", "direct_after", "before", "after_anonymous",
                      "after_visits", "after_stream"):
            point = b[field]
            point["machine"] = previous["machine"]
            point["periods"] = previous["periods"] + point["periods"][1:]
            point["requested"] += 1
            point["accepted"] += 1
        receipts["trials"].append(second)
        self.run_cli(receipts, "browser")
        for value in b.values():
            if isinstance(value, dict) and "periods" in value:
                value["periods"] = value["periods"][1:]
        self.run_cli(receipts, "browser", fail="provider_history")

    def test_stream_requires_ordered_matching_events(self):
        for mutation in (
            lambda s: s["received"].reverse(),
            lambda s: s["received"].append(s["received"][1]),
            lambda s: s["received"][1].update(digest=digest("wrong frame")),
            lambda s: s.update(reconnected=s["first"]),
        ):
            receipts = bundle("browser")
            mutation(receipts["trials"][0]["browser"]["stream"])
            self.run_cli(receipts, "browser", fail="stream")

    def test_browser_timing_boundaries(self):
        self.run_cli(bundle("browser", proxy_extra=7800), "browser")
        self.run_cli(bundle("browser", proxy_extra=7801), "browser", fail="cold_timing")
        self.run_cli(bundle("browser", direct_extra=410000, proxy_extra=412800), "browser")
        self.run_cli(bundle("browser", direct_extra=410000, proxy_extra=412801), "browser",
                     fail="cold_timing")
        receipts = bundle("browser")
        receipts["trials"][0]["browser"]["warm_proxy"]["end"] += 1
        self.run_cli(receipts, "browser", fail="warm_timing")

    def test_unattended_timing_boundary_and_reconnect(self):
        receipts = bundle()
        schedule = receipts["trials"][0]["schedule"]
        schedule["effects"][0]["at"] = EPOCH + 70000
        self.run_cli(receipts)
        schedule["effects"][0]["at"] += 1
        self.run_cli(receipts, fail="scheduled_timing")

        schedule["first_client_at"] = EPOCH + 60000
        schedule["reconnect"]["start"] = EPOCH + 60000
        schedule["effects"][0]["at"] = EPOCH + 61000
        self.run_cli(receipts, fail="client_order")
        schedule["reconnect"]["start"] = EPOCH + 80000
        self.run_cli(receipts, fail="client_order")

    def test_unattended_replay_and_effect(self):
        cases = [
            ("normal_stop", lambda s: s["normal_stop"].update(outcome="forced")),
            ("alarm_replay", lambda s: s["deliveries"].pop()),
            ("alarm_replay", lambda s: s["deliveries"][1].update(id=digest("different alarm"))),
            ("alarm_replay", lambda s: s["deliveries"][1].update(at=EPOCH+51000)),
            ("effect_count", lambda s: s["effects"].append(s["effects"][0])),
            ("effect_count", lambda s: s["effects"].clear()),
            ("effect_identity", lambda s: s.update(marker_readback=digest("other marker"))),
            ("scheduled_periods", lambda s: s["after"].update(accepted=20)),
        ]
        for reason, mutation in cases:
            receipts = bundle()
            mutation(receipts["trials"][0]["schedule"])
            with self.subTest(reason=reason):
                self.run_cli(receipts, fail=reason)

    def test_schedule_receipts_cannot_reuse_marker_across_trials(self):
        receipts = bundle()
        mark = receipts["trials"][0]["schedule"]["marker_digest"]
        second = receipts["trials"][1]["schedule"]
        second["marker_digest"] = second["marker_readback"] = second["effects"][0]["digest"] = mark
        self.run_cli(receipts, fail="schedule_reuse")

    def test_security_and_power_controls(self):
        cases = [
            ("power_veto", lambda c: c["power"][1].update(outcome="stopped")),
            ("revocation", lambda c: c["revoke"][2].update(outcome="verified")),
            ("rotation", lambda c: c["rotate"][3].update(outcome="verified")),
            ("rotation", lambda c: c["rotate"].reverse()),
            ("android", lambda c: c["android"].update(route="proxy")),
        ]
        for reason, mutation in cases:
            receipts = bundle()
            mutation(receipts["trials"][0]["controls"])
            with self.subTest(reason=reason):
                self.run_cli(receipts, fail=reason)

    def test_restore_data_and_write_loss(self):
        for key in ("staged", "unstaged", "untracked", "worktree", "attachments", "marker", "last_write"):
            receipts = bundle("recovery")
            receipts["trials"][0]["recovery"]["restored"]["data"][key] = digest("bad " + key)
            with self.subTest(key=key):
                self.run_cli(receipts, "recovery", fail="restore_data")
        receipts = bundle("recovery")
        receipts["trials"][0]["recovery"]["restored"]["later_write_present"] = True
        self.run_cli(receipts, "recovery", fail="later_write")

    def test_catalog_generations_are_positive_and_may_have_gaps(self):
        for scope in ("recovery", "full"):
            receipts = bundle(scope)
            first = receipts["trials"][0]["recovery"]["catalog"][0]
            with self.subTest(scope=scope, generations=[2, 5]):
                first["number"] = 2
                self.run_cli(receipts, scope)
            with self.subTest(scope=scope, generations=[0, 5]):
                first["number"] = 0
                self.run_cli(receipts, scope, fail="generation")

    def test_restore_latest_wrong_archive_and_independence(self):
        cases = [
            ("generation", lambda r: r["catalog"].reverse()),
            ("generation", lambda r: r["restored"].update(number=4, digest=r["catalog"][0]["digest"])),
            ("wrong_data", lambda r: r["wrong"].update(outcome="verified")),
            ("wrong_data", lambda r: r["wrong"].update(published=True)),
            ("replacement", lambda r: r["restored"]["view"].update(machine=r["fence"]["identity"])),
            ("fence", lambda r: r["fence"].update(outcome="unverified")),
            ("replacement_write", lambda r: r["next_write"].update(read_back=digest("unexpected"))),
        ]
        for reason, mutation in cases:
            receipts = bundle("recovery")
            mutation(receipts["trials"][0]["recovery"])
            with self.subTest(reason=reason):
                self.run_cli(receipts, "recovery", fail=reason)

    def test_restore_marker_and_timing_boundary(self):
        receipts = bundle()
        recovery = receipts["trials"][0]["recovery"]
        recovery["expected"]["marker"] = recovery["restored"]["data"]["marker"] = digest("other")
        self.run_cli(receipts, fail="restore_marker")
        receipts = bundle("recovery")
        recovery = receipts["trials"][0]["recovery"]
        recovery["next_write"]["read_at"] = EPOCH + 310000
        self.run_cli(receipts, "recovery")
        recovery["next_write"]["read_at"] += 1
        self.run_cli(receipts, "recovery", fail="restore_timing")


if __name__ == "__main__":
    unittest.main()
