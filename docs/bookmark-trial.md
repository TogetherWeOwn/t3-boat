# Local bookmark trial

This local drill tests automatic wake with a simulated Boat API. For a short
visit to an already running Boat host without a Boat control key, use the
[fixed bookmark trial](../product/operator/TRIAL.md).

Run the opt-in browser integration from the checkout root on Linux x86-64.
It requires Python 3.12+, Node.js 22+ with npm, stable Rust with Cargo and a
native linker, Git, OpenSSL, and Chromium. Port 3773 on loopback must be free.
The trial installs the locked npm and Cargo dependencies into a temporary
directory and verifies stock T3 Code v0.1.18 before extracting it.

```sh
scripts/check-bookmark --live
scripts/check-bookmark --live --archive /path/to/t3-0.1.18-linux-x64.tar.gz
```

The archive must have SHA-256
`f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`.
Use `--chromium /path/to/chromium` for a different Chromium executable. On a
disposable runner that prevents Chromium sandbox startup, add
`--no-browser-sandbox`. This was necessary on the trial runner.
[Official T3 Code release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18)

The bookmark is `https://t3.example.test`. Chromium's local CONNECT proxy maps
only that name to Miniflare's HTTPS listener. The generated test certificate
is accepted for this run via its public-key pin. Miniflare runs the product
Worker and its SQLite Durable Object on the lockfile's workerd. A simulated Boat
API reports an archived sandbox, accepts one resume, and keeps reporting the
same archived generation until both tabs are waiting. Once Boat reports the
machine running, the private readiness check returns a transient 502.
The browser retries automatically until the runtime is ready within the
seven-minute startup window. A private-port adapter
checks the synthetic Boat cookie and gateway runtime header and forwards real
HTTP and WebSockets to the Rust runtime. The runtime has to find the original
pinned stock identity after T3 restarts.

The trial changes the Rust listener from loopback 8787 to an available port
in a temporary source copy. That lets it run on a runner that reserves 8787
and blocks network namespaces. Stock T3 listens on loopback 3773. The workerd
state, Chromium profile, runtime copy, Git fixture, synthetic credentials,
and stock home are disposable. The app starts with a restricted tool path,
with telemetry disabled and its HTTP(S) proxy aimed at a closed local socket.
The browser and Worker routes stay local. The release and dependency fetches
use their public distribution endpoints.

Successful runs print `PASS` for the release digest and version, anonymous
no-wake behavior, two waiting visits with one resume, native pairing and the
stock project/session/descriptor, WebSocket traffic and reconnect, and the
deep link, spent pairing token and expired lease. A failure exits nonzero. The
trial exercises the public gateway and stock browser experience locally.
Boat billing and hosting, Cloudflare deployment, and model providers are
outside the trial.
