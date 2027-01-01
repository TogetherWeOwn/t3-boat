"""Exercise a stale observation against Linux process-group signals and file receipts."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from policy import Snapshot, stop_veto


TIMEOUT = 4
WRITER = Path(__file__).with_name("writer.py")


def wait_for(predicate, description):
    deadline = time.monotonic() + TIMEOUT
    while not predicate():
        if time.monotonic() >= deadline:
            raise TimeoutError(description)
        time.sleep(0.01)


class FixtureWriter:
    def __init__(self, process, folder):
        self.process = process
        self.folder = folder
        self.accepting = True
        self.accepted = False

    def expect(self, message):
        if not select.select([self.process.stdout], [], [], TIMEOUT)[0]:
            raise TimeoutError(f"writer did not report {message}")
        if self.process.stdout.readline() != message + "\n":
            raise RuntimeError(f"writer did not report {message}")

    def admit(self):
        if not self.accepting:
            return 503
        if not self.accepted:
            self.process.stdin.write("write\n")
            self.process.stdin.flush()
            self.expect("accepted")
            self.accepted = True
        return 202

    def receipts(self):
        return sorted(int(path.name) for path in self.folder.iterdir() if path.name.isdecimal())

    def wait_for_writes(self, count):
        wait_for(lambda: len(self.receipts()) >= count, f"writer receipts did not reach {count}")

    def freeze(self):
        pid = self.process.pid
        os.killpg(pid, signal.SIGSTOP)

        def stopped():
            status = os.waitid(os.P_PID, pid, os.WSTOPPED | os.WNOHANG)
            return status is not None and status.si_status == signal.SIGSTOP

        wait_for(stopped, "kernel did not confirm the stopped child")

    def thaw(self):
        os.killpg(self.process.pid, signal.SIGCONT)


@contextmanager
def writer(folder):
    folder.mkdir()
    with subprocess.Popen(
        [sys.executable, "-IB", str(WRITER), str(folder), str(os.getpid())],
        start_new_session=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as process:
        try:
            fixture = FixtureWriter(process, folder)
            fixture.expect("ready")
            yield fixture
        finally:
            # SIGKILL also terminates a stopped child.
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            process.wait(timeout=TIMEOUT)


class FreezeTests(unittest.TestCase):
    def test_idle_observation_goes_stale_and_gate_does_not_drain(self):
        with tempfile.TemporaryDirectory(prefix="t3-power-", dir="/tmp") as tmp:
            with writer(Path(tmp) / "managed") as managed, writer(Path(tmp) / "outside") as outside:
                observed_active = managed.accepted
                self.assertFalse(observed_active)
                self.assertEqual(managed.receipts(), [])

                self.assertEqual(managed.admit(), 202)  # Accepted after observation.
                self.assertEqual(outside.admit(), 202)
                managed.wait_for_writes(1)
                outside.wait_for_writes(1)
                managed.accepting = False
                self.assertEqual(managed.admit(), 503)
                at_close = len(managed.receipts())
                managed.wait_for_writes(at_close + 3)  # Admission alone does not drain.

                managed.freeze()
                frozen = managed.receipts()
                outside_before = len(outside.receipts())
                outside.wait_for_writes(outside_before + 5)
                outside_during_freeze = len(outside.receipts()) - outside_before
                self.assertEqual(managed.receipts(), frozen)
                self.assertEqual(managed.admit(), 503)
                self.assertEqual(
                    stop_veto(Snapshot(2, ("running",), (), (), ()), now_ms=0, lead_ms=0),
                    "jobs",
                )

                managed.thaw()
                managed.wait_for_writes(len(frozen) + 3)
                receipts = managed.receipts()
                self.assertEqual(receipts, list(range(1, len(receipts) + 1)))
                for sequence in receipts:
                    self.assertEqual((managed.folder / str(sequence)).read_text(encoding="ascii"),
                                     f"fixture-write {sequence}\n")
                print(json.dumps({
                    "passive_active": observed_active,
                    "accepted_in_gap": 202,
                    "admission_closed": 503,
                    "writes_after_gate_close_before_freeze": len(frozen) - at_close,
                    "managed_writes_while_frozen": 0,
                    "outside_writes_while_frozen": outside_during_freeze,
                    "managed_writes_after_thaw": len(receipts) - len(frozen),
                    "stop": "vetoed",
                }), flush=True)

    def test_gate_first_rejects_work_then_retry_succeeds_after_thaw(self):
        with tempfile.TemporaryDirectory(prefix="t3-power-", dir="/tmp") as tmp:
            with writer(Path(tmp) / "managed") as managed:
                managed.accepting = False
                managed.freeze()
                self.assertEqual(managed.admit(), 503)
                self.assertEqual(managed.receipts(), [])
                managed.thaw()
                managed.accepting = True
                self.assertEqual(managed.admit(), 202)
                managed.wait_for_writes(1)
                self.assertEqual(managed.admit(), 202)  # Same fixture work, no second submission.

    def test_cleanup_reaps_child_when_exiting_frozen(self):
        with tempfile.TemporaryDirectory(prefix="t3-power-", dir="/tmp") as tmp:
            with self.assertRaisesRegex(RuntimeError, "fixture abort"):
                with writer(Path(tmp) / "managed") as managed:
                    managed.freeze()
                    raise RuntimeError("fixture abort")
            self.assertEqual(managed.process.returncode, -signal.SIGKILL)
