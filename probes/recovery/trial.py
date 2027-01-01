"""Recover a real, provider-free stock T3 thread through the Rust vault CLI."""

from base64 import b64decode
from contextlib import closing, contextmanager, suppress
import ctypes
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from uuid import uuid4

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "stock"))
import stock

TITLE = "Synthetic recovery thread"
LOST_TITLE = "Synthetic edit after checkpoint"
SECOND_TITLE = "Synthetic second checkpoint"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC"
PR_SET_CHILD_SUBREAPER = 36


def report(message):
    print(f"PASS {message}", flush=True)


def tree_bytes(root):
    """Record file contents, relative names and symlink targets without opening SQLite."""
    tree = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            entry = ("link", os.readlink(path))
        elif path.is_dir():
            entry = ("directory",)
        else:
            stock.require(path.is_file(), "unexpected file type in quiesced data root")
            with path.open("rb") as stream:
                entry = ("file", hashlib.file_digest(stream, "sha256").hexdigest())
        tree[path.relative_to(root)] = entry
    return tree


def wait_for_stock_children():
    # The subreaper adopts any children left behind by stock, including helpers
    # that started in a separate process group.
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            time.sleep(0.05)
    for pid in Path("/proc/thread-self/children").read_text().split():
        with suppress(ProcessLookupError):
            os.kill(int(pid), signal.SIGKILL)
    raise stock.ProbeError("stock left a child process after shutdown")


@contextmanager
def running(t3, root, env):
    base = Path(env["HOME"]) / ".t3"
    try:
        with stock.serve(t3, root, env, base) as identity:
            runtime = json.loads((base / "userdata/server-runtime.json").read_bytes())
            yield identity, runtime["port"]
    finally:
        wait_for_stock_children()


def t3_cli(t3, root, env, *args, check=True):
    return stock.command(
        [t3, *args], cwd=root, env=env | {"T3CODE_HOME": str(Path(env["HOME"]) / ".t3")},
        label=f"stock {' '.join(args[:2])}", check=check,
    )


@contextmanager
def local_session(t3, root, env, node, port):
    issued = json.loads(t3_cli(
        t3, root, env, "auth", "session", "issue", "--ttl", "2m", "--json",
        "--scope", "orchestration:read", "--scope", "orchestration:operate",
    ).stdout)

    def call(tag, payload):
        request = json.dumps({"port": port, "token": issued["token"], "tag": tag, "payload": payload})
        try:
            reply = subprocess.run(
                [node, HERE / "rpc.mjs"], cwd=root, env=env, input=request.encode(),
                capture_output=True, timeout=15,
            )
        except subprocess.TimeoutExpired:
            raise stock.ProbeError(f"stock RPC {tag} timed out") from None
        stock.require(reply.returncode == 0, f"stock RPC {tag} failed")
        return json.loads(reply.stdout)

    try:
        yield call
    finally:
        t3_cli(t3, root, env, "auth", "session", "revoke", issued["sessionId"])


def dispatch(call, kind, **fields):
    reply = call("orchestration.dispatchCommand", {"type": kind, "commandId": str(uuid4()), **fields})
    stock.require(type(reply["sequence"]) is int and reply["sequence"] > 0, f"{kind} did not commit")


def verify_attachment(call, port, attachment_id):
    signed = call("assets.createUrl", {"resource": {"_tag": "attachment", "attachmentId": attachment_id}})
    with closing(http.client.HTTPConnection(stock.HOST, port, timeout=5)) as connection:
        connection.request("GET", signed["relativeUrl"])
        response = connection.getresponse()
        expected = b64decode(PNG)
        stock.require(
            response.status == 200 and response.read(len(expected) + 1) == expected,
            "stock attachment read did not return the fixture bytes",
        )


def verify_thread(cli, project, project_id, worktree, thread_id, title):
    listed = json.loads(cli("thread", "list", "--project", project, "--json").stdout)
    stock.require([row["threadId"] for row in listed] == [thread_id], "project thread list changed")
    result = json.loads(cli("thread", "show", thread_id, "--json").stdout)
    thread = result["thread"]
    stock.require(
        thread["threadId"] == thread_id and thread["projectId"] == project_id
        and thread["title"] == title and thread["worktreePath"] == str(worktree)
        and thread["branch"] == "probe-worktree",
        "stock thread details did not match the saved project, title and worktree",
    )
    stock.require(thread["runCount"] == 0 and result["messages"] == [], "thread has a run or message")


def run_trial(t3, vault, root, export, env, git, node):
    data = Path(env["HOME"])
    projects = data / "projects"
    projects.mkdir()
    project, worktree, verify_git = stock.git_fixture(projects, git, env)
    ignored = worktree / "ignored.txt"
    ignored.write_bytes(b"synthetic ignored draft\n")
    (project / ".git/info/exclude").write_bytes(b"ignored.txt\n")

    def check_git():
        verify_git()
        status = stock.command(
            [git, "-C", worktree, "status", "--porcelain=v1", "--ignored", "--untracked-files=all"],
            cwd=root, env=env, label="Git ignored status",
        ).stdout
        stock.require(
            status == b"AM tracked.txt\n?? untracked.txt\n!! ignored.txt\n"
            and ignored.read_bytes() == b"synthetic ignored draft\n",
            "ignored Git draft changed",
        )

    def cli(*args):
        return t3_cli(t3, root, env, *args)

    store = root / "vault"
    keys = root / "keys"
    store.mkdir()
    keys.mkdir()
    key = keys / "identity"

    def vault_cli(action, *args, artifacts=store, target=data, failure=None):
        result = stock.command(
            [vault, action, "--data-root", target, "--vault-dir", artifacts, "--key", key, *args],
            cwd=root, env=env, label=f"vault {action}", timeout=60, check=failure is None,
        )
        if failure is not None:
            stock.require(
                result.returncode == 1 and not result.stdout and failure in result.stderr,
                f"vault {action} did not reject the negative control",
            )
        elif action != "keygen":
            return json.loads(result.stdout)

    def checkpoint(generation, parent=None):
        expected = tree_bytes(data)
        stock.require(Path(".t3/userdata/statev2.sqlite") in expected, "stock SQLite file is missing")
        number = str(generation)
        args = ["--generation", number, "--quiesced"]
        if parent is not None:
            args.extend(("--parent-sha256", parent))
        receipt = vault_cli("snapshot", *args)
        stock.require(
            receipt["generation"] == generation and receipt["parentSha256"] == parent
            and receipt == vault_cli("snapshot", *args),
            "generation receipt or identical capture retry changed",
        )
        source = store / f"{number}.tar.age"
        copy = export / source.name
        shutil.copyfile(source, copy)
        copy.chmod(0o400)
        pin = ("--generation", number, "--sha256", receipt["sha256"])
        stock.require(
            vault_cli("verify", *pin, artifacts=export) == receipt,
            "ciphertext export did not verify against the capture receipt",
        )
        return expected, pin, receipt

    def restore(capture):
        expected, pin, receipt = capture
        stock.require(not data.exists(), "original data path is still in service")
        stock.require(vault_cli("restore", *pin, artifacts=export) == receipt, "restore receipt changed")
        stock.require(tree_bytes(data) == expected, "quiesced and restored tree bytes differ")

    thread_id = str(uuid4())
    write_after_pin = worktree / "after-checkpoint.txt"
    with running(t3, root, env) as (original, port):
        added = cli("project", "add", project, "--title", "Recovery fixture").stdout
        match = re.match(rb"Added project ([0-9a-f-]{36}) \(Recovery fixture\) at ", added)
        stock.require(match is not None, "stock project add did not return a project ID")
        project_id = match[1].decode()
        with local_session(t3, root, env, node, port) as call:
            dispatch(
                call, "thread.create", threadId=thread_id, projectId=project_id, title=TITLE,
                createdBy="user", creationSource="web",
                modelSelection={"instanceId": "codex", "model": "default"},
                runtimeMode="approval-required", interactionMode="default",
                branch="probe-worktree", worktreePath=str(worktree),
            )
            result = call("assets.persistChatAttachments", {
                "threadId": thread_id, "messageId": str(uuid4()), "attachments": [{
                    "type": "image", "name": "fixture.png", "mimeType": "image/png",
                    "sizeBytes": len(b64decode(PNG)), "dataUrl": "data:image/png;base64," + PNG,
                }],
            })
            attachment_id = result["attachments"][0]["id"]
            verify_attachment(call, port, attachment_id)
        verify_thread(cli, project, project_id, worktree, thread_id, TITLE)
        check_git()
    report("stock saved thread, project, attachment and dirty linked worktree with zero runs")

    vault_cli("keygen")
    first = checkpoint(1)
    first_tree, pin, first_receipt = first
    vault_cli("restore", *pin, artifacts=export, failure=b"destination already exists")
    stock.require(tree_bytes(data) == first_tree, "occupied restore modified its destination")
    report("generation 1 capture retry and independent ciphertext verification; occupied restore rejected")

    with running(t3, root, env) as (identity, port):
        stock.require(identity == original, "original environment identity changed")
        with local_session(t3, root, env, node, port) as call:
            dispatch(call, "thread.metadata.update", threadId=thread_id, title=LOST_TITLE)
        verify_thread(cli, project, project_id, worktree, thread_id, LOST_TITLE)
        write_after_pin.write_bytes(b"synthetic file after checkpoint\n")
    stock.require(write_after_pin.is_file(), "post-checkpoint file was never written")
    data.rename(root / "displaced-1")

    wrong_sha = "0" * 64 if pin[-1] != "0" * 64 else "1" * 64
    vault_cli("restore", *pin[:-1], wrong_sha, artifacts=export, failure=b"SHA-256 pin mismatch")
    stock.require(not data.exists(), "wrong-pin restore installed data")
    fresh_home = root / "fresh-home"
    vault_cli("restore", *pin, artifacts=export, target=fresh_home, failure=b"snapshot data path mismatch")
    stock.require(not fresh_home.exists(), "wrong-path restore installed data")
    report("wrong ciphertext pin and different data path rejected with no installation")

    restore(first)
    with running(t3, root, env) as (identity, port):
        stock.require(identity == original, "generation 1 did not restore the environment identity")
        verify_thread(cli, project, project_id, worktree, thread_id, TITLE)
        stock.require(not write_after_pin.exists(), "generation 1 retained a post-checkpoint file")
        check_git()
        with local_session(t3, root, env, node, port) as call:
            verify_attachment(call, port, attachment_id)
            dispatch(call, "thread.metadata.update", threadId=thread_id, title=SECOND_TITLE)
        verify_thread(cli, project, project_id, worktree, thread_id, SECOND_TITLE)
    report("generation 1 restored identical tree bytes and reopened the same thread; later title and file were lost")

    second = checkpoint(2, first_receipt["sha256"])
    data.rename(root / "displaced-2")
    restore(second)
    with running(t3, root, env) as (identity, port):
        stock.require(identity == original, "generation 2 did not restore the environment identity")
        verify_thread(cli, project, project_id, worktree, thread_id, SECOND_TITLE)
        check_git()
        with local_session(t3, root, env, node, port) as call:
            verify_attachment(call, port, attachment_id)
            titles = call("orchestration.getThreadTitles", {"threadIds": [thread_id]})
            stock.require(titles == {thread_id: SECOND_TITLE}, "restored stock did not resolve the thread title")
    report("generation 2 linked to generation 1, verified and restored identical bytes and the new title")

    fresh_home.mkdir()
    fresh_env = env | {"HOME": str(fresh_home)}
    with running(t3, root, fresh_env) as (identity, port):
        stock.require(identity != original, "fresh stock reused the restored identity")
        missing = t3_cli(t3, root, fresh_env, "thread", "list", "--project", project, "--json", check=False)
        stock.require(
            missing.returncode == 1 and b"No T3 Code project matches '" + os.fsencode(project) + b"'."
            in missing.stderr + missing.stdout,
            "fresh stock did not reject the original project path",
        )
        with local_session(t3, root, fresh_env, node, port) as call:
            titles = call("orchestration.getThreadTitles", {"threadIds": [thread_id]})
            stock.require(titles == {}, "fresh stock resolved the saved thread title")
    report("fresh stock had a different identity and could not open the saved project or thread")


def main():
    parser = stock.Arguments(description=__doc__)
    parser.add_argument("--live", action="store_true", help="opt in to running stock T3 and the vault")
    parser.add_argument("--archive", type=Path, help="local copy of the official stock release archive")
    parser.add_argument("--version", default=stock.VERSION, help=f"the release pin ({stock.VERSION})")
    args = parser.parse_args()
    stock.require(args.live, "recovery trial requires --live")
    stock.require(args.version == stock.VERSION, f"unsupported release version; expected {stock.VERSION}")
    stock.require(args.archive is not None, "recovery trial requires --archive")
    stock.require(platform.system() == "Linux" and platform.machine() == "x86_64", "requires Linux x86_64")
    stock.require(sys.version_info >= (3, 12), "requires Python 3.12 or newer")
    stock.require(os.geteuid() != 0, "run the trial as an unprivileged user")
    stock.require({name for _, name in socket.if_nameindex()} == {"lo"}, "requires a loopback-only network namespace")

    git = stock.binary("git")
    node = stock.binary("node")
    cargo = shutil.which("cargo")  # Keep the rustup proxy name in argv[0].
    stock.require(cargo is not None, "missing prerequisite: cargo")
    os.umask(0o077)
    with (
        tempfile.TemporaryDirectory(prefix="t3-recovery-", dir="/tmp") as directory,
        tempfile.TemporaryDirectory(prefix="t3-recovery-export-", dir="/tmp") as exported,
    ):
        root = Path(directory)
        env = stock.isolated_environment(root, git)
        t3 = stock.install(root, args.archive, None, env)
        stock.verify_version(stock.command([t3, "--version"], cwd=root, env=env, label="stock version").stdout)
        report(f"official archive SHA-256 and stock CLI {stock.VERSION} in loopback-only namespace")
        target = root / "target"
        build_env = {name: os.environ[name] for name in ("PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME") if name in os.environ}
        stock.command(
            [cargo, "build", "--locked", "--offline", "--manifest-path",
             HERE.parents[1] / "product/vault/Cargo.toml", "--target-dir", target],
            cwd=root, env=build_env | {"TMPDIR": str(root)}, label="offline locked vault build", timeout=480,
        )
        report("product/vault Rust CLI built with --locked --offline")
        stock.require(
            ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0,
            "could not track stock descendant processes",
        )
        run_trial(t3, target / "debug/t3-boat-vault", root, Path(exported), env, git, node)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stock.interrupted)
    try:
        main()
    except stock.ProbeError as error:
        sys.exit(f"FAIL {error}")
    except (OSError, ValueError, KeyError, TypeError, IndexError, http.client.HTTPException, tarfile.TarError):
        sys.exit("FAIL recovery trial could not read or write the expected runtime data")
    except KeyboardInterrupt:
        sys.exit("FAIL recovery trial interrupted")
