from dataclasses import replace
import unittest

from policy import Alarm, DAY_MS, FIXED_GRACE_MS, Snapshot, Timer, poll_slot, stop_veto


NOW = 1_000_000
LEAD = 30_000
INTERVAL = 60_000
IDLE = Snapshot(1, (), (), (), ())


class ConsentTests(unittest.TestCase):
    def test_idle_without_stock_consent_vetoes_even_with_confirmed_alarm(self):
        result = stop_veto(IDLE, now_ms=NOW, lead_ms=LEAD, alarm=Alarm(1, None))
        self.assertEqual(result, "no current atomic consent")
        result = stop_veto(replace(IDLE, generation=None), now_ms=NOW, lead_ms=LEAD)
        self.assertEqual(result, "no current atomic consent")

    def test_nonsettled_and_unknown_state_vetoes_even_with_consent(self):
        states = {
            "jobs": ("busy", "queued", "preparing", "starting", "running", "waiting",
                     "waiting-approval", "unknown", "future-state"),
            "workflows": ("running", "queued", "waiting", "waiting-approval", "unknown"),
            "terminals": ("open", "busy", "unknown"),
        }
        for domain, blockers in states.items():
            for value in [None, *((state,) for state in blockers)]:
                with self.subTest(domain=domain, value=value):
                    self.assertEqual(stop_veto(
                        replace(IDLE, **{domain: value}), now_ms=NOW, lead_ms=LEAD,
                        consent_generation=1, alarm=Alarm(1, None),
                    ), domain)
        for timers in (None, (Timer("scheduled"),), (Timer("scheduled", True),),
                       (Timer("running"),), (Timer("unknown"),), (Timer("cancelled", NOW),)):
            with self.subTest(timers=timers):
                self.assertEqual(stop_veto(
                    replace(IDLE, timers=timers), now_ms=NOW, lead_ms=LEAD,
                    consent_generation=1, alarm=Alarm(1, None),
                ), "timers")

    def test_settled_state_needs_explicit_alarm_cancellation(self):
        settled = Snapshot(1, jobs=("succeeded", "failed", "cancelled"),
                           workflows=("completed", "failed", "cancelled"),
                           terminals=("closed", "exited"), timers=(Timer("completed"),))
        self.assertEqual(stop_veto(settled, now_ms=NOW, lead_ms=LEAD, consent_generation=1),
                         "alarm unconfirmed")
        self.assertIsNone(stop_veto(settled, now_ms=NOW, lead_ms=LEAD,
                                   consent_generation=1, alarm=Alarm(1, None)))

    def test_earlier_later_and_cancelled_deadlines_invalidate_old_receipts(self):
        earliest = NOW + 100_000
        prior_alarm = Alarm(1, earliest)
        baseline = replace(IDLE, timers=(Timer("scheduled", earliest),))
        self.assertIsNone(stop_veto(baseline, now_ms=NOW, lead_ms=LEAD,
                                   consent_generation=1, alarm=prior_alarm))
        for generation, deadline in enumerate((NOW + 90_000, NOW + 120_000, None), 2):
            with self.subTest(generation=generation, deadline=deadline):
                timer = Timer("cancelled") if deadline is None else Timer("scheduled", deadline)
                other = Timer("completed") if deadline is None else Timer("scheduled", deadline + 1)
                snapshot = replace(IDLE, generation=generation, timers=(other, timer))
                self.assertEqual(stop_veto(
                    snapshot, now_ms=NOW, lead_ms=LEAD,
                    consent_generation=prior_alarm.generation, alarm=prior_alarm,
                ), "no current atomic consent")
                self.assertEqual(stop_veto(
                    snapshot, now_ms=NOW, lead_ms=LEAD,
                    consent_generation=generation, alarm=prior_alarm,
                ), "alarm unconfirmed")
                self.assertEqual(stop_veto(
                    snapshot, now_ms=NOW, lead_ms=LEAD,
                    consent_generation=generation, alarm=Alarm(generation, earliest),
                ), "alarm unconfirmed")
                current_alarm = Alarm(generation, deadline)
                self.assertIsNone(stop_veto(
                    snapshot, now_ms=NOW, lead_ms=LEAD,
                    consent_generation=generation, alarm=current_alarm,
                ))
                prior_alarm, earliest = current_alarm, deadline

    def test_equal_deadline_does_not_make_old_alarm_current(self):
        deadline = NOW + 100_000
        snapshot = replace(IDLE, generation=2, timers=(Timer("scheduled", deadline),))
        self.assertEqual(stop_veto(snapshot, now_ms=NOW, lead_ms=LEAD,
                                   consent_generation=2, alarm=Alarm(1, deadline)),
                         "alarm unconfirmed")

    def test_timer_crosses_lead_and_due_boundaries_with_same_alarm(self):
        deadline = NOW + LEAD + 1
        snapshot = replace(IDLE, timers=(Timer("scheduled", deadline),))
        alarm = Alarm(1, deadline)
        self.assertIsNone(stop_veto(snapshot, now_ms=NOW, lead_ms=LEAD,
                                   consent_generation=1, alarm=alarm))
        for now in (NOW + 1, deadline, deadline + 1):
            with self.subTest(now=now):
                self.assertEqual(stop_veto(snapshot, now_ms=now, lead_ms=LEAD,
                                           consent_generation=1, alarm=alarm),
                                 "deadline too close")


class ScheduleTests(unittest.TestCase):
    def test_fixed_slot_before_due_at_due_and_at_grace_boundary(self):
        next_day = NOW + DAY_MS
        cases = (
            (NOW - 1, ("waiting", None, NOW)),
            (NOW, ("dispatch", NOW, next_day)),
            (NOW + FIXED_GRACE_MS, ("dispatch", NOW, next_day)),
            (NOW + FIXED_GRACE_MS + 1, ("missed", None, next_day)),
            (next_day - 1, ("missed", None, next_day)),
            (next_day, ("dispatch", next_day, next_day + DAY_MS)),
            (next_day + FIXED_GRACE_MS, ("dispatch", next_day, next_day + DAY_MS)),
            (next_day + FIXED_GRACE_MS + 1, ("missed", None, next_day + DAY_MS)),
        )
        for now, expected in cases:
            with self.subTest(now=now):
                self.assertEqual(poll_slot("fixed", NOW, now), expected)

    def test_late_interval_advances_on_original_cadence_once(self):
        for now in (NOW + 3 * INTERVAL, NOW + 3 * INTERVAL + 1):
            result = poll_slot("interval", NOW, now, interval_ms=INTERVAL)
            self.assertEqual(result, ("dispatch", NOW, NOW + 4 * INTERVAL))
            self.assertEqual(poll_slot("interval", result[2], now, interval_ms=INTERVAL),
                             ("waiting", None, result[2]))

    def test_persisted_overdue_once_dispatches_and_is_then_done(self):
        now = NOW + DAY_MS
        self.assertEqual(poll_slot("once", NOW, now), ("dispatch", NOW, None))
        self.assertEqual(poll_slot("once", None, now), ("waiting", None, None))

    def test_postponement_or_cancelled_slot_wins_before_dispatch(self):
        self.assertEqual(poll_slot("once", NOW, NOW), ("dispatch", NOW, None))
        for current_due in (NOW + LEAD, None):
            with self.subTest(current_due=current_due):
                self.assertEqual(poll_slot("once", current_due, NOW),
                                 ("waiting", None, current_due))

    def test_skip_advances_without_a_new_dispatch_and_is_not_replayed(self):
        for prior in ("queued", "awaiting", "held", "unread-steer"):
            with self.subTest(prior=prior):
                result = poll_slot("interval", NOW, NOW, interval_ms=INTERVAL, previous=prior)
                self.assertEqual(result, ("previous unfinished", NOW, NOW + INTERVAL))
                self.assertEqual(poll_slot("interval", result[2], NOW, interval_ms=INTERVAL),
                                 ("waiting", None, NOW + INTERVAL))
        for gate, outcome in (("nonzero", "gate skipped"), ("timeout", "gate failed")):
            with self.subTest(gate=gate):
                self.assertEqual(poll_slot("fixed", NOW, NOW, gate=gate),
                                 (outcome, NOW, NOW + DAY_MS))
                self.assertEqual(poll_slot("once", NOW, NOW, gate=gate), (outcome, NOW, None))
