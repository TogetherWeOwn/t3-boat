"""Run the stock bookmark trial in a disposable Linux workspace."""

from contextlib import suppress
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "probes/stock"))
from stock import (Arguments, HOST, ProbeError, binary, command, install,
                   isolated_environment, require, verify_version)

PUBLIC = "https://t3.example.test"
BOAT = "https://synthetic-8787.on.boat.dev"


def build(root, port, env):
    source = root / "runtime"
    shutil.copytree(
        ROOT / "product/runtime", source, ignore=shutil.ignore_patterns("target", "__pycache__"),
    )
    main = source / "src/main.rs"
    original = main.read_text()
    listen = 'const LISTEN: &str = "127.0.0.1:8787";'
    require(original.count(listen) == 1, "runtime listener declaration changed")
    main.write_text(original.replace(listen, f'const LISTEN: &str = "127.0.0.1:{port}";'))
    # Resolve the installed rustup toolchain before switching to an empty Cargo home.
    cargo = shutil.which("cargo")
    require(cargo, "missing prerequisite: cargo")
    build_env = {**env, "CARGO_HOME": str(root / "cargo"), "CARGO_TARGET_DIR": str(root / "target")}
    rustup = shutil.which("rustup")
    if rustup and os.path.samefile(cargo, rustup):
        rustup_env = {**env, "RUSTUP_HOME": os.environ.get("RUSTUP_HOME", str(Path.home() / ".rustup"))}
        for tool in ("cargo", "rustc"):
            result = subprocess.run(
                [rustup, "which", tool], cwd=ROOT, env=rustup_env,
                capture_output=True, text=True, timeout=15,
            )
            require(result.returncode == 0, f"rustup could not resolve {tool}")
            if tool == "cargo":
                cargo = result.stdout.strip()
            else:
                build_env["RUSTC"] = result.stdout.strip()
    subprocess.run(
        [cargo, "build", "--quiet", "--locked", "--manifest-path", source / "Cargo.toml"],
        cwd=root, env=build_env, check=True, timeout=300,
    )

    driver = root / "driver"
    shutil.copytree(ROOT / "probes/bookmark", driver, ignore=shutil.ignore_patterns("__pycache__"))
    for name in ("package.json", "package-lock.json"):
        shutil.copyfile(ROOT / "product/edge" / name, driver / name)
    subprocess.run(
        ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
         "--globalconfig", "/dev/null", "--registry", "https://registry.npmjs.org"],
        cwd=driver, env=env, check=True, timeout=180,
    )
    return root / "target/debug/t3-boat-runtime", driver


def trial(root, args, denied_proxy):
    git = binary("git")
    stock_env = isolated_environment(root, git)
    tools_env = {**stock_env, "PATH": f"{root / 'bin'}:{os.defpath}"}
    for name in ("node", "npm", "openssl"):
        executable = binary(name)
        (root / "bin" / name).symlink_to(executable)
    chromium = shutil.which(args.chromium)
    require(chromium, "missing Chromium executable (see --chromium)")
    version = command(["node", "--version"], cwd=root, env=tools_env, label="Node version").stdout
    require(int(version.split(b".")[0][1:]) >= 22, "requires Node.js 22 or newer")
    t3 = install(root, args.archive, binary("curl") if args.archive is None else None, stock_env)
    verify_version(command([t3, "--version"], cwd=root, env=stock_env, label="stock version").stdout)
    print("PASS official archive SHA-256 and stock CLI v0.1.18", flush=True)

    with socket.socket() as check:
        check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            check.bind((HOST, 3773))
        except OSError:
            raise ProbeError("stock loopback port 3773 must be free") from None
    with socket.socket() as reservation:
        reservation.bind((HOST, 0))
        port = reservation.getsockname()[1]
        runtime, driver = build(root, port, tools_env)

    project = root / "bookmark-fixture"
    command([git, "init", "--initial-branch=main", project], cwd=root, env=stock_env,
            label="initialize synthetic project")
    (project / "README.md").write_text("Synthetic bookmark project\n")
    proxy = f"http://{HOST}:{denied_proxy.getsockname()[1]}"
    stock_env.update({
        "T3CODE_HOME": str(root / "t3-home"), "T3CODE_LAN": "false", "DO_NOT_TRACK": "1",
        "NODE_USE_ENV_PROXY": "1", "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "NO_PROXY": HOST,
    })
    settings = root / "trial.json"
    settings.write_text(json.dumps({
        "edge": str(ROOT / "product/edge"), "stock": str(t3), "runtime": str(runtime),
        "port": port, "publicOrigin": PUBLIC, "boatOrigin": BOAT, "project": str(project),
        "stockEnv": stock_env, "chromium": str(Path(chromium).absolute()),
        "noBrowserSandbox": args.no_browser_sandbox,
    }))
    with subprocess.Popen(
        ["node", driver / "trial.mjs", settings], cwd=root, env=tools_env, start_new_session=True,
    ) as run:
        try:
            return run.wait(timeout=180)
        finally:
            if run.poll() is None:
                run.terminate()
                try:
                    run.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    # The group contains only the trial and its children, including stock T3.
                    with suppress(ProcessLookupError):
                        os.killpg(run.pid, signal.SIGKILL)
                    run.wait()


def main():
    parser = Arguments(description=__doc__)
    parser.add_argument("--live", action="store_true", help="opt in to running stock T3 and Chromium locally")
    parser.add_argument("--archive", type=Path, help="verify a local copy of the official archive")
    parser.add_argument("--chromium", default="chromium", help="Chromium-compatible browser executable")
    parser.add_argument("--no-browser-sandbox", action="store_true", help="for runners that forbid Chromium sandboxing")
    args = parser.parse_args()
    require(args.live, "bookmark integration requires --live")
    require(platform.system() == "Linux" and platform.machine() == "x86_64", "requires Linux x86_64")
    require(sys.version_info >= (3, 12), "requires Python 3.12 or newer")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="t3-bookmark-", dir="/tmp") as directory:
        with socket.socket() as denied_proxy:
            denied_proxy.bind((HOST, 0))
            return trial(Path(directory), args, denied_proxy)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    try:
        sys.exit(main())
    except (ProbeError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"FAIL bookmark trial setup: {error}")
    except KeyboardInterrupt:
        sys.exit("FAIL bookmark trial interrupted")
