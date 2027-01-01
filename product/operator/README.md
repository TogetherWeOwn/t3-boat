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
| `boat-check running\|start\|archived\|activate --holds FILE` | Read-only checks of the pinned personal sandbox, exact labels, local hold list, stable state and applicable included capacity. |
| `ready` | Checks the private runtime's authenticated readiness, pinned environment and stock version. |
| `status`, `pause`, `unpause --holds FILE` | Use the Worker operator routes. A state change is requested once and a lost reply gets one readback. Status performs no Boat call. |
| `rotate-stage`, `rotate-finish` | Stage an ID-pinned secret set while archived, then adopt or cancel it after verifying the approved Cloudflare version. |
| `export`, `verify-backup` | Run the committed Vault verifier on the independent copy. Export accepts its exact next receipt into `backup.json`. The real install's data path is `/srv/t3-boat/data`. |

Boat provisioning and writes, Cloudflare changes, writer fencing, ciphertext
transfer and restore are owner steps. The operator's local hold check cannot
govern an enabled Worker's own browser-triggered resume or lease renewal.
Coordinate holds with a confirmed Worker pause.

Production uses a custom domain. For a disposable Free account test only,
verify the account ID and workers.dev label together in Cloudflare first.
Use fresh state under an existing private parent. For example, with synthetic
coordinates and an unused Worker name, run

```bash
product/operator/t3-boat-op --state "$HOME/.local/state/t3-boat/t3-check-01" init \
  --worker t3-check-01 --account 0123456789abcdef0123456789abcdef \
  --disposable-workers-dev owner-test --origin https://t3-check-01.owner-test.workers.dev \
  --machine bx_23456789 --subdomain synthetic --size small
```

Only the exact Worker and account label match. See the operations guide
for readiness, deployment and mandatory test key cleanup.

Run `scripts/test-operator` for loopback fixtures. Set `T3_OPERATOR_VAULT` to an
absolute path to the built Vault and `T3_OPERATOR_WRANGLER` to a trusted
Wrangler executable to include the real backup drill and deploy dry run.
