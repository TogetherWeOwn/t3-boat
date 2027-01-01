# T3 Code on Boat

Set up a private home for your T3 Code workspace on Boat. Open one HTTPS bookmark in your browser, sign in, and pair the browser with T3 Code. On later visits the bookmark can bring the same machine back and return you to your saved workspace and threads.

This is an unofficial, single-owner host for stock T3 Code **0.1.18** on a dedicated Linux x86_64 Boat sandbox. The bookmark presents an owner login on the public HTTPS address. Keep the Boat port private and the stock T3 port on loopback.

## Before you install

| Capability | What to expect |
| --- | --- |
| Browser bookmark | An eligible signed-in browser visit can wake the pinned machine. The gateway waits for the expected T3 environment to become ready. API calls and sockets cannot wake it. |
| Sign-in and pairing | The owner key opens a 12-hour gateway session. Each browser profile also needs a native T3 pairing and session with its own expiry and revocation. Gateway logout blocks new admissions. Idle sockets can stay open until they send traffic or disconnect. |
| Native clients | The bookmark is for personal browser use. Stock Android direct wake is unavailable. Desktop and standalone clients are outside this integration. See [device limits and testing](docs/devices.md). |
| Capacity and leases | The gateway requires an explicitly free next start and included capacity for lease extensions. Paid capacity can incur charges through Boat. Review pricing and limits and leave Keep Going disabled. Boat can archive at TTL expiry while T3 is still working. |
| Stop and schedules | There is no automatic stop and no automatic synchronization with stock task deadlines. Keep the machine running when work or a deadline depends on it. See the [power contract](docs/power-contract.md) and [available edge controls](product/edge/README.md#controls). |
| Recovery | Recovery goes back to the last verified encrypted generation kept off the machine. Later writes can be lost. Take a quiesced backup and retain its key and accepted digest independently. See the [vault](product/vault/README.md) and [saved-thread recovery trial](docs/recovery-trial.md). |
| Optional bucket files | A private mount can hold ordinary files. Keep T3 state, repositories and recovery archives on other storage. See [optional files](docs/files.md). |

## Quick start

1. Run the offline checks below on Linux x86_64.
2. Follow the [operator guide](docs/operations.md) to prepare one dedicated personal sandbox, install the pinned T3 runtime and configure the Worker on a stable HTTPS origin. Confirm private ingress, readiness and capacity before relying on resume.
3. Sign in at the bookmark with the gateway owner key. Open a freshly minted T3 pairing link on that same origin in the browser profile you use for the bookmark. Confirm that you can reopen a saved thread.
4. Verify an off-machine backup before keeping work you need to recover.

## Checks and components

Run the complete suite from the root of a checkout or extracted source archive on Linux x86_64. Use Bash, GNU core utilities and tar, Git, jq, Python 3.12+ with SQLite support, the `sqlite3` CLI, Node.js 22+ with npm, and current stable Rust with Cargo, rustfmt, Clippy and a native linker. Building both locked binaries requires Rust 1.88+. The tests use synthetic data and local services. Dependency setup can fetch locked packages.

```sh
scripts/check-product
```

This runs the offline probe, runtime and Vault checks, local Worker and browser unit tests, and the acceptance, operator, power and files suites. See [check details and the opt-in stock probe](docs/compatibility.md#run-the-checks).

On a disposable runner, opt into the [local bookmark trial](docs/bookmark-trial.md) or [saved-thread recovery trial](docs/recovery-trial.md#run-on-a-disposable-linux-x86_64-runner). Two other checks require a disposable installation and are outside the offline suite.

- [`scripts/check-live-browser`](product/acceptance/browser/README.md) exercises pairing, anonymous access and reconnect in Chromium. Owner visits can wake the machine.
- [`probes/recovery/fixture.py`](probes/recovery/README.md) seeds a fresh test host and verifies the saved thread, attachment and Git state after reboot or restore. Keep the receipt private.

- [Browser gateway and lifecycle](product/edge/README.md)
- [Host runtime and stock smoke test](product/runtime/README.md)
- [Live acceptance checklist](docs/live-acceptance.md) and [receipt verifier](product/acceptance/README.md)

Live acceptance remains open. Use the checklist to verify a specific installation and report the scope verified.
