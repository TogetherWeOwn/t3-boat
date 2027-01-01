# T3 Boat operator CLI

Use the [operations guide](../../docs/operations.md) for the approved setup,
maintenance, backup, rotation and recovery steps. Run this executable with
Python 3.9+ on a trusted Linux operator machine. Every command takes
`--state /absolute/path` before the command. Use a separate state directory
for each incarnation. `init` creates it with mode 0700 under an existing
parent. Inputs that contain secrets or identity pins use caller-owned regular
files at mode 0600. The CLI writes one JSON object to stdout on success and a
fixed diagnostic to stderr on failure. Keep the directory out of version
control and under a single operator's control.

| Command | Interface |
| --- | --- |
| `init` | Records the Worker account, name, HTTPS origin and exact Boat identity. Generates four independent keys and stages `runtime.json` before bootstrap. Supply `--expect-environment` for a replacement. |
| `pin FILE` | Records the canonical UUID from the bootstrapped host. Repeated calls require the same ID. |
| `boat-key FILE`, `port-import FILE` | Import the raw scoped Boat API key and the official private localhost 8787 JSON receipt. |
| `dry-run` | Checks local setup progress without contacting a remote service. |
| `bundle` | Produces the private Wrangler config, ES modules and JSON bulk secrets. Use the same reviewed checkout to reproduce an existing bundle. |
| `trial-bundle --holds FILE` | Opt into the [fixed-deadline bookmark trial](TRIAL.md) on an already running disposable machine. Follow that path before issuing any Boat API key. |
| `boat-check running\|start\|archived\|activate --holds FILE` | Read-only checks of the pinned personal sandbox, exact labels, local hold list, stable state and applicable included capacity. |
| `ready` | Checks the private runtime's authenticated readiness, pinned environment and stock version. |
| `status`, `pause`, `unpause --holds FILE` | Use the Worker operator routes. A state change is requested once and a lost reply gets one readback. Status performs no Boat call. |
| `wake-status`, `wake-cancel --revision N` | Read the one-shot wake or cancel it, even while paused or held. Neither contacts Boat. |
| `wake-set UTC --revision N --holds FILE` | Create or replace the wake after the same checks as `boat-check activate`. Supply a future `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ`. |
| `rotate-stage`, `rotate-finish` | Stage an ID-pinned secret set while archived, then adopt or cancel it after verifying the approved Cloudflare version. |
| `export`, `verify-backup` | Run the committed Vault verifier on the independent copy. Export accepts its exact next receipt into `backup.json`. The real install's data path is `/srv/t3-boat/data`. |

The [one-shot wake](../edge/README.md#one-shot-operator-wake) requires completed
automatic setup and no pending rotation. Read `wake-status` and supply its
`revision` explicitly. The CLI sends at most one write with that quoted
`If-Match` and reads back once after a lost reply. Check `wake-status` before
retrying with the original revision. Pause disarms a pending wake.

Starting a stopped host requests a **15-minute TTL**. A running lease may
expire sooner. Schedule, change and verify the job separately in stock T3.

Boat provisioning and writes, Cloudflare changes, writer fencing, ciphertext
transfer and restore are owner steps. The operator's local hold check cannot
govern an enabled Worker's own browser-triggered resume or lease renewal.
Coordinate holds with a confirmed Worker pause.

With Boat CLI v1.0.211, follow the guide's `boat info` exit and jq checks
before setup. Creating the 30-day machine-scoped key requires a Boat owner
session with `account.admin`. On 403, stop and verify the owner session and
key inventory. Never substitute a broad key. The pinned private port URL may
include a decimal `&_generation=1` suffix. Only `_token` supplies the
`_port_auth` cookie. Reimporting the same credential is safe.

Production uses a custom domain. For a disposable workers.dev test, use an
existing owner-approved Workers Paid account with an explicit budget or an
eligible existing Free account. Verify the account ID, existing subdomain and
unused Worker name together in Cloudflare. Leave shared settings unchanged.
Use fresh state under an existing private parent. With synthetic coordinates, run

```bash
product/operator/t3-boat-op --state "$HOME/.local/state/t3-boat/t3-check-01" init \
  --worker t3-check-01 --account 0123456789abcdef0123456789abcdef \
  --disposable-workers-dev owner-test --origin https://t3-check-01.owner-test.workers.dev \
  --machine bx_23456789 --subdomain synthetic --size small
```

Only the exact Worker and account label match. For automatic operation with
a scoped Boat key, follow the operations guide
for readiness, deployment and cleanup of trial keys, Worker and Boat resources
even after a failed test.

Run `scripts/test-operator` with Bash and jq for the setup checks and loopback
fixtures. Set `T3_OPERATOR_VAULT` to an
absolute path to the built Vault and `T3_OPERATOR_WRANGLER` to a trusted
Wrangler executable to include the real backup drill and deploy dry run.
