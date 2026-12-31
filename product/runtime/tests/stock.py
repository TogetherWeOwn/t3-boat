"""Opt-in loopback smoke test. Use a digest-verified stock T3 v0.1.18 bundle."""

import argparse
import base64
import contextlib
import http.client
import json
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import time

PUBLIC = "https://t3.example.test"
BOAT = "https://test-8787.on.boat.dev"
TOKEN = "A" * 43
READY = "/_t3/ready"
TICKET = "/api/auth/websocket-ticket"


def request(port, method, path, *, headers=None, data=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(method, path, body=data, headers=headers or {})
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


@contextlib.contextmanager
def process(args, *, env, cwd):
    child = subprocess.Popen(
        args, env=env, cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        yield child
    finally:
        child.terminate()
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def command(args, env, cwd=None, *, check=True):
    return subprocess.run(
        args, env=env, cwd=cwd, check=check, timeout=75, capture_output=True, text=True,
    )


def stock_websocket(port, headers):
    key = base64.b64encode(b"fixture-16-bytes").decode()
    request_headers = {
        **headers,
        "Host": "test-8787.on.boat.dev",
        "Connection": "Upgrade",
        "Upgrade": "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
    }
    handshake = "GET /ws?orchestrationProtocol=2 HTTP/1.1\r\n" + "".join(
        f"{name}: {value}\r\n" for name, value in request_headers.items()
    ) + "\r\n"
    with socket.create_connection(("127.0.0.1", port), timeout=5) as ws:
        ws.sendall(handshake.encode("ascii"))
        with ws.makefile("rb") as stream:
            status = stream.readline().split()
            assert status[:2] == [b"HTTP/1.1", b"101"], "stock WebSocket handshake"
            response_headers = http.client.parse_headers(stream)
            assert response_headers["Upgrade"].lower() == "websocket"
            payload = b"boat"
            mask = b"test"
            ws.sendall(b"\x89\x84" + mask + bytes(b ^ mask[i] for i, b in enumerate(payload)))
            for _ in range(10):
                frame = stream.read(2)
                assert len(frame) == 2, "stock WebSocket closed before pong"
                opcode, size = frame[0] & 15, frame[1] & 127
                if size == 126:
                    size = struct.unpack("!H", stream.read(2))[0]
                elif size == 127:
                    size = struct.unpack("!Q", stream.read(8))[0]
                assert size <= 65536, "oversize WebSocket smoke frame"
                received = stream.read(size)
                if opcode == 10:
                    assert received == payload, "stock WebSocket pong payload"
                    return
            raise AssertionError("stock WebSocket pong missing")


def smoke(runtime, stock, root, port):
    env = {
        "HOME": str(root),
        "T3CODE_HOME": str(root / ".t3"),
        "PATH": "/usr/bin:/bin",
        "NO_COLOR": "1",
        "DO_NOT_TRACK": "1",
        "T3CODE_LAN": "false",
    }
    projects = root / "projects"
    projects.mkdir()
    config = root / "runtime.json"
    config.write_text(json.dumps({
        "publicOrigin": PUBLIC, "boatOrigin": BOAT, "runtimeToken": TOKEN,
    }))
    pin = root / "environment-id"
    stock_args = [stock, "serve", "--mode", "web", "--host", "127.0.0.1", "--port", "3773"]
    ingress = {
        "Host": "test-8787.on.boat.dev",
        "X-T3-Boat-Runtime": TOKEN,
        "Cookie": "_port_auth=synthetic-boat-cookie",
    }

    for required in (3773, port):
        with socket.socket() as check:
            check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            check.bind(("127.0.0.1", required))
    assert command([stock, "--version"], env).stdout.strip() == "t3 v0.1.18"
    with process(stock_args, env=env, cwd=projects):
        environment_id = command([runtime, "discover", config], env).stdout.strip()
        status, _, descriptor = request(3773, "GET", "/.well-known/t3/environment")
        assert status == 200 and json.loads(descriptor)["environmentId"] == environment_id
        pin.write_text(environment_id + "\n")

    with process(stock_args, env=env, cwd=projects) as app:
        command([runtime, "verify", config, pin], env)
        wrong = root / "wrong-id"
        wrong.write_text("c5529799-fb1d-43e4-9cac-aa63ffced92a\n")
        denied = command([runtime, "serve", config, wrong], env, check=False)
        assert denied.returncode == 1 and "differs from the pin" in denied.stderr
        with socket.socket() as check:
            check.bind(("127.0.0.1", port))

        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notification:
            notification.bind(str(root / "notify"))
            notification.settimeout(8)
            runtime_env = {**env, "NOTIFY_SOCKET": str(root / "notify")}
            with process([runtime, "serve", config, pin], env=runtime_env, cwd=root):
                assert notification.recv(512) == b"READY=1\n"
                assert request(port, "GET", READY)[0] == 401
                status, headers, body = request(port, "GET", READY, headers=ingress)
                assert status == 200 and headers["Cache-Control"] == "no-store"
                assert json.loads(body) == {
                    "ok": True, "environmentId": environment_id, "version": "0.1.18",
                }
                status, headers, _ = request(port, "GET", "/pair", headers=ingress)
                assert status == 200 and headers["Content-Type"].startswith("text/html")

                pairing = json.loads(command([
                    stock, "auth", "pairing", "create", "--ttl", "1m",
                    "--base-url", PUBLIC, "--json",
                ], env, projects).stdout)
                assert pairing["pairUrl"].startswith(PUBLIC + "/pair#token=")
                browser = {**ingress, "Origin": BOAT, "Content-Type": "application/json"}
                status, headers, body = request(
                    port, "POST", "/api/auth/browser-session",
                    headers=browser, data=json.dumps({"credential": pairing["credential"]}),
                )
                assert status == 200 and json.loads(body)["authenticated"] is True
                cookie = headers["Set-Cookie"]
                assert all(attr in cookie.lower() for attr in ("secure", "httponly", "samesite=lax"))
                browser["Cookie"] += "; " + cookie.split(";", 1)[0]
                status, _, body = request(port, "GET", "/api/auth/session", headers=browser)
                assert status == 200 and json.loads(body)["authenticated"] is True
                stock_websocket(port, browser)

                bearer = command([
                    stock, "auth", "session", "issue", "--scope", "orchestration:read",
                    "--ttl", "5s", "--token-only",
                ], env, projects).stdout.strip()
                bearer_headers = {**ingress, "Authorization": "Bearer " + bearer}
                assert request(port, "POST", TICKET, headers=bearer_headers)[0] == 200
                expires = time.monotonic() + 10
                while True:
                    status, _, _ = request(port, "POST", TICKET, headers=bearer_headers)
                    if status == 401:
                        break
                    assert status == 200 and time.monotonic() < expires, "stock credential expiry"
                    time.sleep(0.25)

                app.terminate()
                app.wait(timeout=15)
                status, headers, body = request(port, "GET", READY, headers=ingress)
                assert (status, body) == (503, b"") and headers.get("Location") is None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path)
    parser.add_argument("stock", type=Path)
    parser.add_argument("--runtime-port", type=int, default=8787)
    args = parser.parse_args()
    # Keep the Unix notification socket path short even with a long TMPDIR.
    with tempfile.TemporaryDirectory(prefix="t3-boat-stock-", dir="/tmp") as directory:
        smoke(args.runtime.resolve(strict=True), args.stock.resolve(strict=True),
              Path(directory), args.runtime_port)
    print("Stock T3 0.1.18 passed identity, restart, browser pairing, secure cookie, WebSocket, expiry and outage checks.")
