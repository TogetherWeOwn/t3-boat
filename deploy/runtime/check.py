"""One stock workspace read before systemd starts the relay."""

import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import time

HOME = Path("/srv/t3-boat/data")
BASE = HOME / ".t3"
PROJECTS = HOME / "projects"
T3 = "/opt/t3-boat/t3-0.1.18/t3"


def run(*args):
    return subprocess.run(args, capture_output=True, timeout=6, stdin=subprocess.DEVNULL)


def instance():
    # The CLI discovers its server by base directory, not by an explicit port.
    record = json.loads((BASE / "userdata/server-runtime.json").read_bytes())
    if not isinstance(record, dict) or record.get("origin") != "http://127.0.0.1:3773":
        return None
    pid = run("systemctl", "show", "-p", "MainPID", "--value", "t3-boat-app.service")
    if pid.returncode:
        return None
    main = int(pid.stdout)
    if main <= 0 or record.get("pid") != main or record.get("port") != 3773:
        return None

    sockets = run("ss", "-Hltnp", "sport = :3773")
    lines = sockets.stdout.splitlines()
    if sockets.returncode or len(lines) != 1 or lines[0].split()[3:4] != [b"127.0.0.1:3773"]:
        return None
    return main if f"pid={main},".encode() in lines[0] else None


def can_list():
    result = run(T3, "thread", "list", "--project", PROJECTS, "--json")
    if result.returncode == 0:
        return isinstance(json.loads(result.stdout), list)
    # 0.1.18 resolves the path through the server first. An empty workspace
    # returns this exact lookup miss, never a successful thread array.
    missing = (f"No T3 Code project matches '{PROJECTS}'. "
               "Pass a project id or a path inside a project.\n")
    return result.returncode == 1 and not result.stdout and result.stderr == missing.encode()


def main():
    if (
        os.geteuid() == 0 or os.geteuid() != pwd.getpwnam("t3-app").pw_uid
        or os.environ.get("HOME") != str(HOME) or os.getcwd() != str(PROJECTS)
        or os.environ.get("T3CODE_HOME") != str(BASE) or os.environ.get("T3CODE_LAN") != "false"
    ):
        sys.exit("Unexpected T3 check account or environment.")

    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            pid = instance()
            if pid and can_list() and instance() == pid:
                return
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
        time.sleep(1)
    sys.exit("Stock T3 workspace read failed. Relay startup blocked.")


if __name__ == "__main__":
    main()
