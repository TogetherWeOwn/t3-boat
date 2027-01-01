#!/usr/bin/env -S python3 -EBs
"""Seed or verify the operator's disposable Boat fixture on already-running stock T3."""

from base64 import b64decode
from contextlib import closing, nullcontext
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import stat
import sys
import tempfile
from uuid import UUID, uuid4

import trial
from trial import stock

TITLE = "Boat acceptance notebook"


def check_server(state, port, expected):
    runtime = json.loads((state / "server-runtime.json").read_bytes())
    stock.require(
        runtime["host"] == stock.HOST and runtime["port"] == port
        and runtime["origin"] == f"http://{stock.HOST}:{port}",
        "stock runtime does not match the loopback address",
    )
    with closing(http.client.HTTPConnection(stock.HOST, port, timeout=5)) as connection:
        connection.request("GET", "/.well-known/t3/environment")
        response = connection.getresponse()
        stock.require(response.status == 200, "stock descriptor unavailable")
        descriptor = json.loads(response.read(65536))
    stock.require(
        descriptor["serverVersion"] == stock.VERSION.removeprefix("v")
        and descriptor["environmentId"] == expected == (state / "environment-id").read_text().strip(),
        "stock version or environment mismatch",
    )


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_receipt(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        stock.require(
            stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
            and not info.st_mode & 0o077 and info.st_size <= 1024,
            "expected a private, owner-only receipt",
        )
        receipt = json.load(stream)
    stock.require(set(receipt) == {"environment", "project", "thread", "attachment", "sha256"},
                  "unexpected receipt fields")
    return receipt


def fingerprint(root, git, env):
    """Cover both indexes, working bytes, linked registration, ignored draft and marker."""
    digest = hashlib.sha256()

    def include(data):
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)

    def include_file(path):
        stock.require(stat.S_ISREG(path.lstat().st_mode), "expected regular fixture files")
        include(path.read_bytes())

    for path in (root / "project", root / "linked-worktree"):
        stock.require(path.resolve(strict=True) == path, "unexpected Git fixture path")
        for args in (
            ("worktree", "list", "--porcelain"), ("symbolic-ref", "HEAD"),
            ("rev-parse", "--path-format=absolute", "--git-common-dir"),
            ("status", "--porcelain", "--ignored", "--untracked-files=all"),
            ("ls-files", "--stage"), ("show", ":tracked.txt"),
        ):
            include(stock.command([git, *args], cwd=path, env=env, label="Git readback").stdout)
        include_file(path / "tracked.txt")
        include_file(path / "untracked.txt")
    include_file(root / "linked-worktree/ignored.txt")
    include_file(root / "marker")
    return digest.hexdigest()


def seed(root, git, env, cli, call, environment):
    project = root / "project"
    missing = cli("thread", "list", "--project", project, "--json", check=False)
    stock.require(
        missing.returncode == 1 and b"No T3 Code project matches '" + os.fsencode(project) + b"'."
        in missing.stdout + missing.stderr, "expected an unregistered fixture project",
    )
    root.mkdir()
    project, worktree, verify = stock.git_fixture(root, git, env)
    (project / ".git/info/exclude").write_bytes(b"ignored.txt\n")
    (worktree / "ignored.txt").write_bytes(b"synthetic ignored draft\n")
    verify()
    with (root / "marker").open("xb") as marker:
        marker.write(uuid4().hex.encode() + b"\n")
        marker.flush()
        os.fsync(marker.fileno())
    sync_directory(root)
    sync_directory(root.parent)
    digest = fingerprint(root, git, env)

    # Managed policy otherwise logs an INFO line before the registration result.
    added = cli("project", "add", project, "--title", "Boat acceptance", "--log-level", "error").stdout
    match = re.match(rb"Added project ([0-9a-f-]{36}) \(Boat acceptance\) at ", added)
    stock.require(match is not None, "stock project registration failed")
    project_id, thread = match[1].decode(), str(uuid4())
    trial.dispatch(
        call, "thread.create", projectId=project_id, threadId=thread, title=TITLE,
        createdBy="user", creationSource="web", branch="probe-worktree", worktreePath=str(worktree),
        modelSelection={"instanceId": "codex", "model": "default"},
        runtimeMode="approval-required", interactionMode="default",
    )
    result = call("assets.persistChatAttachments", {
        "threadId": thread, "messageId": str(uuid4()), "attachments": [{
            "type": "image", "name": "fixture.png", "mimeType": "image/png",
            "sizeBytes": len(b64decode(trial.PNG)), "dataUrl": "data:image/png;base64," + trial.PNG,
        }],
    })
    return dict(environment=environment, project=project_id, thread=thread,
                attachment=result["attachments"][0]["id"], sha256=digest)


def verify(receipt, root, git, env, cli, call, port):
    project, thread = receipt["project"], receipt["thread"]
    stock.require(
        str(UUID(thread)) == thread and str(UUID(project)) == project
        and re.fullmatch(thread + "-[0-9a-f-]{36}", receipt["attachment"]),
        "invalid fixture IDs",
    )
    stock.require(fingerprint(root, git, env) == receipt["sha256"], "Git fixture or marker changed")
    trial.verify_thread(cli, root / "project", project, root / "linked-worktree", thread, TITLE)
    trial.verify_attachment(call, port, receipt["attachment"])


def main():
    parser = stock.Arguments(description=__doc__, allow_abbrev=False)
    parser.add_argument("mode", choices=("seed", "verify"), help="seed reads the pinned UUID from stdin")
    parser.add_argument("--disposable", action="store_true", required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--port", default="3773")
    parser.add_argument("--t3", type=Path, default=Path("/opt/t3-boat/t3-0.1.18/t3"))
    args = parser.parse_args()
    stock.require(sys.platform == "linux" and os.geteuid() != 0, "run as the Linux T3 app user")
    stock.require(re.fullmatch("[1-9][0-9]{0,4}", args.port) and int(args.port) <= 65535
                  and args.port != "8787", "invalid stock port")
    port = int(args.port)
    os.umask(0o077)
    home, base = Path(os.environ["HOME"]), Path(os.environ["T3CODE_HOME"])
    projects = home / "projects"
    root = projects / "boat-acceptance"
    stock.require(base == home / ".t3", "expected T3CODE_HOME under HOME")
    for path in (home, base, base / "userdata", projects):
        stock.require(path.resolve(strict=True) == path and path.is_dir()
                      and path.stat().st_uid == os.geteuid(), "expected installed app-owned directories")

    path = args.receipt
    stock.require(path.parent.resolve(strict=True) == path.parent and not path.is_relative_to(home)
                  and path.name not in ("", ".."), "use an absolute receipt path outside HOME")
    creating = args.mode == "seed"
    if creating:
        stock.require(not os.path.lexists(path) and not any(projects.iterdir()),
                      "receipt or projects directory occupied")
        stock.require(not sys.stdin.isatty(), "pipe the pinned environment UUID to seed")
        environment = sys.stdin.read(39).removesuffix("\n")
    else:
        receipt = read_receipt(path)
        environment = receipt["environment"]
    stock.require(str(UUID(environment)) == environment, "invalid environment pin")
    check_server(base / "userdata", port, environment)
    git, node = stock.binary("git"), stock.binary("node")
    env = {
        "HOME": str(home), "T3CODE_HOME": str(base), "PATH": os.defpath, "LC_ALL": "C",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0",
        "T3CODE_TELEMETRY_ENABLED": "false", "OTEL_SDK_DISABLED": "true", "T3CODE_LAN": "false",
    }

    def cli(*command, **kwargs):
        return trial.t3_cli(args.t3, projects, env, *command, **kwargs)

    node_check = stock.command(
        [node, "-e", "if (parseInt(process.versions.node, 10) < 22 || "
                     "typeof WebSocket !== 'function') process.exit(1)"],
        cwd=projects, env=env, label="Node WebSocket check", check=False,
    )
    stock.require(node_check.returncode == 0, "the app user needs Node 22+ with WebSocket")
    stock.verify_version(cli("--version").stdout)
    # Check receipt storage before mutation. Publish without replacement only after revocation.
    output = tempfile.NamedTemporaryFile(dir=path.parent) if creating else nullcontext()
    with output as pending:
        with trial.local_session(args.t3, projects, env, node, port) as call:
            if creating:
                receipt = seed(root, git, env, cli, call, environment)
            verify(receipt, root, git, env, cli, call, port)
        if creating:
            pending.write(json.dumps(receipt).encode() + b"\n")
            pending.flush()
            os.fsync(pending.fileno())
            os.link(pending.name, path)
    if creating:
        sync_directory(path.parent)
    trial.report("environment, empty thread, Git bytes, marker and attachment verified")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stock.interrupted)
    try:
        main()
    except stock.ProbeError as error:
        sys.exit(f"FAIL {error}")
    except (Exception, KeyboardInterrupt):
        sys.exit("FAIL fixture interrupted or unexpected local data or command result")
