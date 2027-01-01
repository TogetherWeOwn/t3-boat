"""Disposable Linux child that acknowledges admission and publishes sequenced writes."""

import ctypes
import os
from pathlib import Path
import select
import signal
import sys
import time


def main(folder, parent_pid):
    # PR_SET_PDEATHSIG. The parent PID check covers death before the call.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl(PR_SET_PDEATHSIG)")
    if os.getppid() != parent_pid:
        return 2
    deadline = time.monotonic() + 20
    print("ready", flush=True)
    if not select.select([sys.stdin], [], [], max(0, deadline - time.monotonic()))[0]:
        return 2
    if sys.stdin.readline() != "write\n":
        return 2
    print("accepted", flush=True)

    staging = folder / "pending"
    sequence = 0
    while time.monotonic() < deadline:
        sequence += 1
        with staging.open("w", encoding="ascii") as output:
            output.write(f"fixture-write {sequence}\n")
            output.flush()
            os.fsync(output.fileno())
        staging.replace(folder / str(sequence))
        time.sleep(0.02)
    return 0


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), int(sys.argv[2])))
