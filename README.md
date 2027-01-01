# T3 Code on Boat

This unofficial, single-owner **pre-release** runs stock T3 Code **v0.1.18** on a dedicated Linux x86_64 Boat sandbox. Your repositories, T3 state and threads live on that machine. A Cloudflare Worker handles access at one public HTTPS bookmark. Keep the Boat port private and T3 on loopback.

**First visit.** Sign in with the gateway owner key. Open a short-lived native T3 pairing link in the same browser profile and save a test thread. Bookmark the plain origin, without the pairing link.

**Next visit.** Open the bookmark and reopen the same thread. In automatic mode an eligible signed-in visit can wake the same machine and wait for T3. The fixed trial needs the machine to stay running.

## Choose a setup

Run the [offline checks](#checks-and-components) first.

- **Try the bookmark first.** Follow the [fixed bookmark trial](product/operator/TRIAL.md) on an approved, already running host and an existing workers.dev subdomain. Use synthetic data. The Worker gets no Boat control key. Access ends at the earlier of lease expiry or 30 minutes from issuance. Retries keep that deadline. The trial cannot wake, renew or stop the host. Neither mode falls back to the other. Pause is permanent. Clean up even after failure and start a fresh installation for automatic wake.
- **Use automatic wake.** Follow the [production setup](docs/operations.md) with your own hostname and a restricted Boat API key for the Worker. The [disposable workers.dev setup](docs/operations.md#optional-disposable-trial-on-workersdev) tests this same automatic mode with a key.

For either setup, use the [pairing command in step 3](docs/operations.md#3-deploy-and-open-the-bookmark) on the running host. Run `t3 auth pairing create` with `--base-url` set to the exact HTTPS bookmark origin. Keep the five-minute link private.

## Before you rely on it

| Capability | What to expect |
| --- | --- |
| Browser bookmark | Confirm private access, readiness and capacity before relying on automatic wake. The gateway waits for the expected T3 environment. API calls and sockets cannot wake it. |
| Sign-in and pairing | The owner key opens a 12-hour gateway session. Each browser profile also needs a native T3 pairing and session with its own expiry and revocation. Gateway logout blocks new admissions. Idle sockets can stay open until they send traffic or disconnect. |
| Native clients | The bookmark is for personal browser use. Stock Android direct wake is unavailable. Desktop and standalone clients are outside this integration. See [device limits and testing](docs/devices.md). |
| Capacity and leases | For automatic use, disable Keep Going **and** set extra starts to `fail`. Leaving the mode at `wallet` blocks resumes and extensions even when disabled. Resumes require a zero-dollar next start. Resumes and extensions require included capacity. Review Boat and Cloudflare costs separately. |
| Stop and schedules | There is no automatic idle stop. Quiet work can outlast the lease and Boat can archive at TTL expiry. Check the [lease and hold controls](product/edge/README.md#controls). In automatic mode, set a [one-shot UTC wake](product/edge/README.md#one-shot-operator-wake) separately. It does not track stock task deadlines or guarantee a run. See the [power contract](docs/power-contract.md). |
| Recovery | Before keeping important work, pause writes and verify an encrypted backup off-machine. Retain its key and accepted digest independently. Confirm restoration by reopening the saved thread from that verified generation. Later writes can be lost. See the [vault](product/vault/README.md) and [saved-thread recovery trial](docs/recovery-trial.md). |
| Optional bucket files | A private mount can hold ordinary files. Keep T3 state, repositories and recovery archives on other storage. See [optional files](docs/files.md). |

## Checks and components

Run the complete suite from the root of a checkout or extracted source archive on Linux x86_64. Use Bash, GNU core utilities and tar, Git, jq, Python 3.12+ with SQLite support, the `sqlite3` CLI, Node.js 22+ with npm, and current stable Rust with Cargo, rustfmt, Clippy and a native linker. Building both locked binaries requires Rust 1.88+. The tests use synthetic data and local services. Dependency setup can fetch locked packages.

```sh
scripts/check-product
```

This runs the offline probe, runtime and Vault checks, local Worker and browser unit tests, and the acceptance, operator, power and files suites. See [check details and the opt-in stock probe](docs/compatibility.md#run-the-checks).

These opt-in drills run locally on a disposable Linux x86_64 runner.

- [Stock compatibility](docs/compatibility.md#run-the-checks) checks identity and Git worktrees after copying and restoring stopped state, without saved threads.
- [Browser bookmark](docs/bookmark-trial.md) exercises Chromium pairing and reconnect through the Worker with simulated Boat wake.
- [Stock scheduling](docs/schedule-trial.md) checks an overdue gate after restart, without Boat wake or a provider run.
- [Saved-thread recovery](docs/recovery-trial.md#run-on-a-disposable-linux-x86_64-runner) restores verified generations on one runner, without a replacement machine.

Two checks need a disposable installation.

- [`scripts/check-live-browser`](product/acceptance/browser/README.md) exercises pairing, anonymous access and reconnect in Chromium. Owner visits can wake the machine.
- [`probes/recovery/fixture.py`](probes/recovery/README.md) seeds a fresh test host and verifies the saved thread, attachment and Git state after reboot or restore. Keep the receipt private.

See the [gateway](product/edge/README.md), [host runtime](product/runtime/README.md) and [live acceptance checklist](docs/live-acceptance.md) with its [receipt verifier](product/acceptance/README.md). Live acceptance remains open. Local drills establish neither a live deployment nor client parity.
