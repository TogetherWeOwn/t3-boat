#!/usr/bin/env python3
"""Verify and exercise the pinned stock Linux release on disposable state."""

import argparse
from contextlib import closing, contextmanager, suppress
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time


VERSION = "v0.1.18"
ARCHIVE = "t3-0.1.18-linux-x64.tar.gz"
SHA256 = "f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2"
URL = f"https://github.com/pingdotgg/t3code/releases/download/{VERSION}/{ARCHIVE}"
HOST = "127.0.0.1"


class ProbeError(Exception):
    """A failure message safe to print without stock output or local paths."""


class Arguments(argparse.ArgumentParser):
    def error(self, _message):
        raise ProbeError("invalid arguments (see --help)")


def require(condition, message):
    if not condition:
        raise ProbeError(message)


def binary(name):
    path = shutil.which(name)
    require(path is not None, f"missing prerequisite: {name}")
    return Path(path).resolve()


def command(args, *, cwd, env, label, timeout=15, check=True):
    try:
        result = subprocess.run(
            args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise ProbeError(f"{label} timed out") from None
    require(not check or result.returncode == 0, f"{label} exited {result.returncode}")
    return result


def verify_archive(archive):
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    require(digest == SHA256, "archive SHA-256 mismatch")


def verify_version(output):
    require(output.strip() == f"t3 {VERSION}".encode(), "unexpected stock CLI version")


def install(root, local_archive, curl, env):
    archive = root / ARCHIVE
    if local_archive is not None:
        require(local_archive.is_file(), "local release archive is missing or not a file")
        # Verify the same private copy that is extracted.
        shutil.copyfile(local_archive, archive)
    else:
        command(
            [curl, "-q", "--fail", "--silent", "--location", "--proto", "=https",
             "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "180",
             "--output", archive, URL],
            cwd=root, env=env, label="official release download", timeout=185,
        )
    verify_archive(archive)
    with tarfile.open(archive, "r:gz") as source:
        source.extractall(root, filter="data")
    return root / "t3-linux-x64" / "t3"


def isolated_environment(root, git):
    home = root / "home"
    home.mkdir()
    tools = root / "bin"
    tools.mkdir()
    (tools / "git").symlink_to(git)
    # Stock serve queries a login shell for PATH. Give it a shell with no profiles.
    shell = tools / "probe-shell"
    shell.write_text('#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', encoding="utf-8")
    shell.chmod(0o700)
    return {
        "HOME": str(home),
        "PATH": str(tools),
        "SHELL": str(shell),
        "TMPDIR": str(root),
        "LC_ALL": "C",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "T3CODE_TELEMETRY_ENABLED": "false",
        "OTEL_SDK_DISABLED": "true",
        "T3CODE_LOG_LEVEL": "none",
        "T3CODE_TRACE_MIN_LEVEL": "none",
        "T3CODE_TRACE_TIMING_ENABLED": "false",
    }


def git_fixture(root, git, env):
    def run(path, *args, label="Git fixture"):
        return command([git, "-C", path, *args], cwd=root, env=env, label=label).stdout

    project = root / "project"
    worktree = root / "linked-worktree"
    run(root, "init", "--initial-branch=main", project)
    run(
        project, "worktree", "add", "--orphan", "-b", "probe-worktree", worktree,
        label="Git worktree add --orphan (required)",
    )
    for path in (project, worktree):
        staged = f"{path.name} staged\n"
        (path / "tracked.txt").write_text(staged, encoding="utf-8")
        run(path, "add", "tracked.txt")
        (path / "tracked.txt").write_text(staged + "unstaged edit\n", encoding="utf-8")
        (path / "untracked.txt").write_text(f"{path.name} untracked\n", encoding="utf-8")

    def verify():
        worktrees = run(project, "worktree", "list", "--porcelain").decode().splitlines()
        require(
            [line for line in worktrees if line.startswith("worktree ")]
            == [f"worktree {project}", f"worktree {worktree}"],
            "Git worktree registration or paths changed",
        )
        for path, branch in ((project, "main"), (worktree, "probe-worktree")):
            require(
                run(path, "rev-parse", "--path-format=absolute", "--git-common-dir").strip()
                == os.fsencode(project / ".git"),
                "Git worktree no longer shares the project repository",
            )
            require(
                run(path, "symbolic-ref", "--short", "HEAD").strip() == branch.encode(),
                "Git branch changed",
            )
            require(
                run(path, "status", "--porcelain=v1", "--untracked-files=all")
                == b"AM tracked.txt\n?? untracked.txt\n",
                "Git staged, unstaged or untracked status changed",
            )
            staged = f"{path.name} staged\n".encode()
            require(run(path, "show", ":tracked.txt") == staged, "Git staged bytes changed")
            require(
                (path / "tracked.txt").read_bytes() == staged + b"unstaged edit\n",
                "Git unstaged bytes changed",
            )
            require(
                (path / "untracked.txt").read_bytes() == f"{path.name} untracked\n".encode(),
                "Git untracked bytes changed",
            )

    return project, worktree, verify


def wait_for_server(process, state):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        code = process.poll()
        require(code is None, f"stock serve exited before readiness (status {code})")
        try:
            runtime = json.loads((state / "server-runtime.json").read_bytes())
            port = runtime["port"]
            require(
                runtime["pid"] == process.pid and type(port) is int and 0 < port < 65536
                and runtime["origin"] == f"http://{HOST}:{port}",
                "stock runtime record did not identify this loopback server",
            )
            with closing(http.client.HTTPConnection(HOST, port, timeout=2)) as connection:
                connection.request("GET", "/.well-known/t3/environment")
                response = connection.getresponse()
                if response.status == 200:
                    return json.loads(response.read(65536))
        except (FileNotFoundError, ConnectionError, TimeoutError, http.client.HTTPException):
            pass
        time.sleep(0.2)
    raise ProbeError("stock loopback descriptor did not become ready")


@contextmanager
def serve(t3, root, env, base):
    state = base / "userdata"
    process = subprocess.Popen(
        [t3, "serve", "--no-browser", "--host", HOST],
        cwd=root, env=env | {"T3CODE_HOME": str(base)}, start_new_session=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        descriptor = wait_for_server(process, state)
        identity = descriptor["environmentId"]
        require(descriptor["serverVersion"] == VERSION.removeprefix("v"), "wrong server version")
        require(
            isinstance(identity, str) and identity and identity.strip()
            and (state / "environment-id").read_text(encoding="utf-8").strip() == identity,
            "missing or inconsistent environment-id",
        )
        yield identity
        require(process.poll() is None, "stock serve exited before controlled shutdown")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                code = process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
                raise ProbeError("stock serve did not stop after SIGTERM") from None
            require(code == 0, f"stock serve did not stop cleanly (status {code})")


def exercise(t3, root, env, project, worktree, verify_git):
    base = root / "t3-home"

    def t3_cli(label, cli_base, *args, check=True):
        return command(
            [t3, *args], cwd=root, env=env | {"T3CODE_HOME": str(cli_base)},
            label=label, check=check,
        )

    def thread_list(cli_base, *, missing=False):
        result = t3_cli(
            "thread list", cli_base, "thread", "list", "--project", project, "--json",
            check=not missing,
        )
        if missing:
            require(
                result.returncode == 1
                and b"No T3 Code project matches '" + os.fsencode(project) + b"'."
                in result.stderr + result.stdout,
                "empty base did not return the expected project-not-found failure",
            )
        else:
            require(json.loads(result.stdout) == [], "expected an empty thread list for the project")

    with serve(t3, root, env, base) as original:
        t3_cli("project add", base, "project", "add", project)
        thread_list(base)
        verify_git()
        print("PASS stock readiness and project-by-path thread list", flush=True)

    snapshot = root / "snapshot"
    snapshot.mkdir()
    # Copy back to the original absolute paths, including Git's linked worktree metadata.
    for path in (base, project, worktree):
        path.rename(snapshot / path.name)
    for path in (base, project, worktree):
        shutil.copytree(snapshot / path.name, path, symlinks=True)

    with serve(t3, root, env, base) as restored:
        require(restored == original, "environment-id changed after snapshot restore")
        thread_list(base)
        verify_git()
        print("PASS restored environment-id, project, Git changes and linked worktree", flush=True)

    empty_base = root / "empty-t3-home"
    with serve(t3, root, env, empty_base) as empty:
        require(empty != original, "empty base reused the restored environment-id")
        thread_list(empty_base, missing=True)
        print("PASS empty base has a different identity and rejects the project path", flush=True)


def main():
    parser = Arguments(description=__doc__)
    parser.add_argument("--live", action="store_true", help="explicitly opt in to running stock T3")
    parser.add_argument("--archive", type=Path, help="verify a local copy instead of downloading")
    parser.add_argument("--version", default=VERSION, help=f"the release pin ({VERSION})")
    args = parser.parse_args()
    require(args.live, "stock integration requires --live")
    require(args.version == VERSION, f"unsupported release version; expected {VERSION}")
    require(platform.system() == "Linux" and platform.machine() == "x86_64", "requires Linux x86_64")
    require(sys.version_info >= (3, 12), "requires Python 3.12 or newer")
    git = binary("git")
    curl = binary("curl") if args.archive is None else None
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="t3-stock-", dir="/tmp") as directory:
        root = Path(directory)
        env = isolated_environment(root, git)
        t3 = install(root, args.archive, curl, env)
        verify_version(command([t3, "--version"], cwd=root, env=env, label="stock version").stdout)
        print(f"PASS official archive SHA-256 and stock CLI {VERSION}", flush=True)
        project, worktree, verify_git = git_fixture(root, git, env)
        # Reserve a loopback port without listening, so HTTP(S) proxy attempts fail locally.
        with socket.socket() as denied_proxy:
            denied_proxy.bind((HOST, 0))
            proxy = f"http://{HOST}:{denied_proxy.getsockname()[1]}"
            exercise(
                t3, root, env | {
                    "NODE_USE_ENV_PROXY": "1",
                    "HTTP_PROXY": proxy,
                    "HTTPS_PROXY": proxy,
                    "NO_PROXY": HOST,
                }, project, worktree, verify_git,
            )


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    try:
        main()
    except ProbeError as error:
        sys.exit(f"FAIL {error}")
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError):
        sys.exit("FAIL stock probe could not read or write the expected runtime data")
    except KeyboardInterrupt:
        sys.exit("FAIL stock probe interrupted")
