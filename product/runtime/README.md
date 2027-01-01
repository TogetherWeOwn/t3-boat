# T3 Code on Boat

This is an unofficial single-owner host for stock T3 Code **0.1.18** on a dedicated Linux x86-64 Boat machine. The Worker owns public HTTPS access and any wake behavior. Bookmark the Worker's `PUBLIC_ORIGIN` and keep using that origin for pairing and sessions.

## Install and bootstrap

1. On a compatible Linux x86-64 build machine, use stable Rust 1.88+ with Cargo and a native linker. The locked ICU 2.4 dependencies require Rust 1.88. Use a target directory outside the checkout.

   ```sh
   export CARGO_TARGET_DIR="$(mktemp -d)"
   cargo build --release --locked --manifest-path product/runtime/Cargo.toml
   ```

2. Stage the resulting `t3-boat-runtime` binary and the official `t3-0.1.18-linux-x64.tar.gz` on the dedicated machine. Use systemd with file credentials, the `%d` credential-directory specifier and a system bus, Python 3, Bash, GNU core utilities/tar/diff, `awk`, `flock`, `runuser`, `useradd`, and `ss`. Run the installer from a trusted copy of `deploy/runtime`, with all three unit files, `check.py` and `t3-policy.json` beside it. The installer copies and verifies the archive before extraction. It refuses to overwrite different installed files, including an older relay unit or an existing T3 policy. [Official T3 Code v0.1.18 release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18)

   ```sh
   sudo deploy/runtime/install.sh install "$CARGO_TARGET_DIR/release/t3-boat-runtime" \
     /path/to/t3-0.1.18-linux-x64.tar.gz
   ```

   The expected archive SHA-256 is `f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`. The binaries go under `/opt/t3-boat`. The install step leaves service startup to bootstrap.

3. Create `/etc/t3-boat/runtime.json` as root with owner and group `root:root` and mode `0600`. Use a private source file and the same runtime token as the Worker. The example uses synthetic values. Origins are canonical HTTPS origins without a trailing slash. The Boat origin uses the private port hostname for this machine. Encode 32 random bytes as unpadded base64url for the 43-character runtime token.

   ```json
   {
     "publicOrigin": "https://t3.example.test",
     "boatOrigin": "https://example-8787.on.boat.dev",
     "runtimeToken": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
   }
   ```

4. Run `sudo deploy/runtime/install.sh bootstrap`. Bootstrap starts the loopback T3 service, reads its live descriptor, and verifies that the service owns the only port 3773 listener. It pins the observed UUID once at `/etc/t3-boat/environment-id` (`root:root`, mode `0600`). On first pinning it restarts T3 and verifies the same UUID and version. Systemd runs the Python 3 [startup check](#startup-and-recovery) and requires an authenticated workspace read before starting the runtime. Bootstrap enables the app and relay only after the runtime binds and reports ready. Repeating bootstrap reuses the pin and leaves running stock alone. Keep the pin with the corresponding data when restoring the same environment.

5. Publish only port 8787 through Boat's private localhost hosting, and give the Worker its Boat origin and `_port_auth` value. The Worker should verify `GET /_t3/ready` before admitting traffic. Use the private Boat host settings for port 8787 and keep port 3773 unhosted. [Boat port hosting](https://docs.boat.dev/hosting/host-cli#boat-host-sandbox-id-port)

The app runs as `t3-app` in `t3-boat-app.service` on `127.0.0.1:3773`. Its home is `/srv/t3-boat/data`, its `T3CODE_HOME` is `/srv/t3-boat/data/.t3`, and its projects directory and working directory are `/srv/t3-boat/data/projects`. The installer preserves existing data and requires these directories to be private and owned by `t3-app`. The stock managed policy disables T3 Connect, telemetry, and built-in updates on this dedicated machine. The runtime runs as `t3-boat-runtime` in `t3-boat-runtime.service` on `127.0.0.1:8787`. Systemd gives this user copies of the root-only configuration and pin as service credentials.

On the running host, replace `https://t3.example.com` with the approved `PUBLIC_ORIGIN`. Use a private terminal, keep the token and link out of logs and chat, and open the link in the owner's browser. Stock startup pairing output is suppressed in the app unit.

```sh
(
  cd / &&
  sudo -u t3-app env HOME=/srv/t3-boat/data T3CODE_HOME=/srv/t3-boat/data/.t3 \
    /opt/t3-boat/t3-0.1.18/t3 auth pairing create \
    --base-url https://t3.example.com --ttl 5m --label "Owner browser"
)
```

## Startup and recovery

Every systemd relay start requires a fresh `t3-boat-check.service` run. As `t3-app` with the app's home, working directory and policy, it runs `t3 thread list --project /srv/t3-boat/data/projects --json`. It matches stock's local discovery record and sole `127.0.0.1:3773` listener to the app's main PID before and after the read. The CLI needs write access under `.t3` even for this read. The check creates no project, thread or pairing and invokes no provider.

Stock 0.1.18 has no project-list command. The check accepts a JSON array on success or the exact exit-1 project lookup miss for that path after a server read. This lets a new workspace start without a seed project. Other CLI failures block startup. The check discards CLI output, retries for 45 seconds with six-second command limits and has a 60-second systemd start timeout. The runtime still verifies the pinned descriptor before binding. Direct binary launches and subsequent `/_t3/ready` requests only check the descriptor.

If startup fails, keep traffic closed. Inspect `sudo systemctl show -p ActiveState,Result,MainPID t3-boat-{app,check,runtime}.service` and `sudo journalctl -u t3-boat-check.service -b`. Check the installed files, service ownership and loopback listener. Retry bootstrap after correcting the cause. Never delete locks or replace the pin to force startup. If a normal manual restart is necessary, first confirm no active or pending work, close sessions and ensure quiescence. Stop the relay, restart the app with systemd, then rerun bootstrap. If quiescence is uncertain, leave stock running.

## Worker and runtime interface

- For each request, the Worker supplies Boat's `_port_auth` cookie and a single `X-T3-Boat-Runtime` header. It removes its edge authentication and rewrites an existing browser `Origin` to `BOAT_ORIGIN` after validating it at the edge. Keep absent Origins absent.
- The runtime requires the configured token and accepts a supplied Origin only when it exactly matches `BOAT_ORIGIN`. The proxy removes private credentials, caller-supplied forwarding headers, hop-by-hop headers, and trailers. It sets `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto` for the public HTTPS address and rewrites an existing `Origin` to `PUBLIC_ORIGIN`. It preserves stock T3 credentials, the request target, streaming HTTP data, and WebSocket traffic. A missing or wrong runtime token returns **401** and a wrong Origin returns **403**. Malformed or repeated boundary headers return **400**.
- Keep `/_t3` and its descendants off the browser-facing routes. The sole control request is authenticated `GET /_t3/ready` with no body or query. The runtime probes the stock `/.well-known/t3/environment` descriptor at startup and on every readiness request. A valid descriptor with the pinned UUID and supported version returns **200**, `Cache-Control: no-store`, and `{"ok":true,"environmentId":"<pinned UUID>","version":"0.1.18"}`. Unavailable, invalid, wrong-version, or wrong-identity stock responses return an empty **503**. Other control paths return **404**. The runtime has no stop endpoint or automatic sleep behavior.
- Relative redirects resolve under the public bookmark. Stock redirects to the configured Boat origin or the stock loopback port are rewritten to the public origin. A redirect to a different destination, or an ambiguous `Location`, returns an empty **502**. This includes third-party HTTP redirects. Host-only T3 cookies pass through. The runtime token stays valid until the configuration changes and the runtime is restarted. T3 session expiry is enforced by stock T3.
- `t3-boat-runtime validate CONFIG` checks the configuration. `discover CONFIG` prints the UUID of a compatible stock descriptor without opening the proxy port. `verify CONFIG PIN` checks the live descriptor against the pin. `serve CONFIG PIN` performs that check before listening. Use `-` for `CONFIG` to read JSON from standard input. Bootstrap uses this to pass the root-only configuration across `runuser`. The pin file contains the canonical UUID with an optional final newline.

## Checks

Use current stable Rust with rustfmt and Clippy for the checks. The [complete offline suite](../../docs/compatibility.md#run-the-checks) has additional prerequisites and omits the final Python smoke test.

```sh
export CARGO_TARGET_DIR="$(mktemp -d)"
cd product/runtime
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked
python3 -B tests/stock.py "$CARGO_TARGET_DIR/debug/t3-boat-runtime" /path/to/verified/t3-linux-x64/t3
```

The Rust tests use synthetic HTTP and WebSocket servers on loopback. The opt-in stock smoke test requires free ports 3773 and 8787 and a checksum-verified stock bundle. It uses a fresh temporary home and synthetic credentials to test restart, the pinned identity, browser pairing, secure cookies, a WebSocket ping and pong, expiry of a stock bearer credential, and readiness after stock exits.

Run the installer regression as root inside a fresh, disposable Linux x86-64 systemd fixture with only loopback, with the installer prerequisites and `curl` available. Discard the fixture after the check.

```sh
deploy/runtime/test-install.sh --disposable /path/to/t3-boat-runtime /path/to/t3-0.1.18-linux-x64.tar.gz
```

The test uses the real install paths and synthetic configuration. It denies IPv4 only to the check, verifies that a valid descriptor cannot start the relay, then restores access and retries with the same app PID. It also checks private modes, systemd credentials, loopback listeners, pinned readiness, reruns and pin rejection. A disposable project exercises real empty thread lists across graceful, interrupted and repeated starts. To exercise a PAM-supplied permissive umask, the disposable fixture's `/etc/pam.d/runuser` can include `session optional pam_umask.so umask=0022 nousergroups`.

On loopback-only Ubuntu 24.04 with the pinned archive, the fresh lookup returned the exact project miss. With the synthetic project, each stopped-server list failed and each restart returned `[]`. Blocking the CLI kept port 8787 closed despite a matching descriptor. In separate delay checks, pausing the disposable app for seven seconds at startup or nine seconds with its listener bound kept the relay closed until the same app resumed and readiness returned 200.
