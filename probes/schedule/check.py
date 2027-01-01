"""Check an overdue stock T3 gate across two unattended Linux restarts."""

from contextlib import contextmanager, suppress
import ctypes
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "recovery"))
import trial
from trial import stock

require = stock.require


@contextmanager
def server(t3, root, env):
    # stock.serve probes HTTP immediately. Defer that until after observation.
    process = subprocess.Popen(
        [t3, "serve", "--no-browser", "--host", stock.HOST], cwd=root, env=env,
        start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        yield process
        require(process.poll() is None, "stock exited before shutdown")
    finally:
        try:
            process.terminate()
            require(process.wait(timeout=15) == 0, "unclean stock shutdown")
        finally:
            if process.poll() is None:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
            trial.wait_for_stock_children()


def seed(call, project_id, due):
    def save(title):
        key = f"scheduled-task:{uuid4()}"
        task = {
            "id": key, "title": title, "projectId": project_id,
            "enabled": True, "schedule": {"type": "once", "runAt": due},
            "workspaceStrategy": {"type": "root"},
            "gateScript": f"printf '%s\\n' '{key}' >> effects\nexit 1",
            "prompt": "synthetic-placeholder",
            "modelSelection": {"instanceId": "fixture", "model": "unused"},
            "runtimeMode": "approval-required", "interactionMode": "default",
        }
        saved = call("scheduledTasks.upsert", task)["task"]
        expected = dict(task, nextRunAt=due, runCount=0, lastRunAt=None,
                        lastRunError=None, lastRunStatus="never", threadId=None)
        require(expected.items() <= saved.items(), "stock did not save the requested one-time gate")
        return saved

    control = save("Paused control")
    paused = call("scheduledTasks.setEnabled", {"id": control["id"], "enabled": False})["task"]
    require(paused == dict(control, enabled=False, nextRunAt=None, updatedAt=paused["updatedAt"]),
            "pause did not clear the control deadline")
    return save("Overdue gate"), paused


def snapshot(cli, node, root, env, port):
    issued = json.loads(cli("auth", "session", "issue", "--ttl", "2m", "--json",
                            "--scope", "orchestration:read").stdout)
    try:
        result = subprocess.run(
            [node, HERE / "snapshot.mjs"], cwd=root, env=env, capture_output=True, timeout=15,
            input=json.dumps({"port": port, "token": issued["token"]}).encode(),
        )
        require(result.returncode == 0, "scheduledTasks.subscribe failed")
        tasks = json.loads(result.stdout)
        require(len(tasks) == 2, "unexpected task count")
        return {task["id"]: task for task in tasks}
    finally:
        cli("auth", "session", "revoke", issued["sessionId"])


def observe(process, state, effects, expected):
    # No HTTP health check, CLI, or RPC until this process has started and
    # the exact marker has survived a window longer than two five-second ticks.
    limit = time.monotonic() + 45
    while time.monotonic() < limit:
        require(process.poll() is None, "stock exited during unattended startup")
        try:
            runtime = json.loads((state / "server-runtime.json").read_bytes())
            if runtime["pid"] == process.pid and effects.stat().st_size:
                break
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        time.sleep(0.1)
    else:
        raise stock.ProbeError("unattended startup or marker timed out")
    require(effects.read_bytes() == expected, "wrong or duplicate unattended effect")
    time.sleep(11)
    require(process.poll() is None and effects.read_bytes() == expected,
            "server exited or marker changed before reconnect")


def exercise(t3, root, env, node):
    state = Path(env["T3CODE_HOME"]) / "userdata"
    project = Path(env["HOME"]) / "project"
    project.mkdir()
    effects = project / "effects"

    def cli(*args):
        return trial.t3_cli(t3, root, env, *args)

    def connect(process):
        descriptor = stock.wait_for_server(process, state)
        require(descriptor["serverVersion"] == stock.VERSION[1:], "unexpected server version")
        require(descriptor["environmentId"] == (state / "environment-id").read_text().strip(),
                "unexpected environment")
        runtime = json.loads((state / "server-runtime.json").read_bytes())
        return descriptor["environmentId"], runtime["port"]

    with server(t3, root, env) as process:
        original, port = connect(process)
        added = cli("project", "add", project, "--title", "Schedule").stdout
        match = re.match(rb"Added project ([0-9a-f-]{36}) \(Schedule\) at ", added)
        require(match, "project registration failed")
        with trial.local_session(t3, root, env, node, port) as call:
            deadline = int(time.time()) + 15
            due = datetime.fromtimestamp(deadline, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
            active, paused = seed(call, match[1].decode(), due)

    remaining = deadline - time.time()
    require(0 < remaining <= 15, "stock must stop before the deadline")
    require(not effects.exists(), "gate ran before shutdown")
    trial.report(f"saved both tasks, paused control and stopped cleanly before {due}")
    time.sleep(remaining + 1)
    require(time.time() > deadline and not effects.exists(), "expected overdue task with no effects")

    expected = active["id"].encode() + b"\n"
    for restart in (1, 2):
        with server(t3, root, env) as process:
            observe(process, state, effects, expected)
            trial.report(f"restart {restart} before reconnect, one matching marker, zero control markers")
            identity, port = connect(process)
            require(identity == original, "environment changed on restart")
            tasks = snapshot(cli, node, root, env, port)
            if restart == 1:
                updated = tasks[active["id"]]["updatedAt"]
                require(datetime.fromisoformat(updated).timestamp() >= deadline,
                        "gate advanced before its deadline")
                active = dict(active, nextRunAt=None, updatedAt=updated)
            require(tasks == {active["id"]: active, paused["id"]: paused},
                    "unexpected persisted tasks, deadlines or run history")
            require(json.loads(cli("thread", "list", "--project", project, "--json").stdout) == [],
                    "unexpected thread materialization")
        require(effects.read_bytes() == expected, "missing, wrong or duplicate effect after shutdown")
        trial.report(f"restart {restart} deadline cleared, control still paused, zero runs and threads")


def main():
    parser = stock.Arguments(prog="check-schedule", description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true", help="opt in to disposable stock execution")
    parser.add_argument("--archive", type=Path, default=Path(stock.ARCHIVE),
                        help=f"local official archive (default: ./{stock.ARCHIVE})")
    args = parser.parse_args()
    require(args.live, "schedule trial requires --live")
    require(sys.platform == "linux" and platform.machine() == "x86_64", "requires Linux x86_64")
    require(sys.version_info >= (3, 12), "requires Python 3.12+")
    require(os.geteuid() != 0, "run as an unprivileged user")
    require({name for _, name in socket.if_nameindex()} == {"lo"}, "requires loopback-only namespace")
    require(ctypes.CDLL(None).prctl(trial.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0,
            "could not track stock descendants")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="t3-schedule-", dir="/tmp") as directory:
        root = Path(directory)
        env = stock.isolated_environment(root, stock.binary("git"))
        env["T3CODE_HOME"] = str(Path(env["HOME"]) / ".t3")
        env["T3CODE_LAN"] = "false"
        node = stock.binary("node")
        t3 = stock.install(root, args.archive, None, env)
        stock.command([node, "-e", "if (parseInt(process.versions.node) < 22 || "
                       "typeof WebSocket !== 'function') process.exit(1)"],
                      cwd=root, env=env, label="Node 22+ WebSocket check")
        stock.verify_version(stock.command([t3, "--version"], cwd=root, env=env, label="stock version").stdout)
        trial.report(f"official SHA-256 and stock {stock.VERSION} in loopback-only namespace")
        exercise(t3, root, env, node)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stock.interrupted)
    try:
        main()
    except stock.ProbeError as error:
        sys.exit(f"FAIL {error}")
    except subprocess.TimeoutExpired:
        sys.exit("FAIL stock shutdown or subscription timed out")
    except KeyboardInterrupt:
        sys.exit("FAIL schedule trial interrupted")
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        sys.exit("FAIL unexpected local data or command result")
