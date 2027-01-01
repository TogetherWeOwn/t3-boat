# Disposable bookmark without a Boat API key

`trial-bundle` writes a private local bundle. It never changes power, lease
or paid settings, or deploys a Worker. Rehearse from the checkout root with
trusted Wrangler 4.177.0 on PATH. This uses synthetic fixtures and no accounts.

```bash
wrangler_path=$(type -P wrangler) &&
T3_OPERATOR_WRANGLER="$wrangler_path" scripts/test-operator OperatorTest.test_wrangler_dry_run
```

## Fresh installation

1. Use synthetic data and an **already running** isolated personal machine.
   Follow the [disposable account and origin setup](../../docs/operations.md#optional-disposable-trial-on-workersdev)
   and step 1 in one Bash shell. Keep its variables and helpers. Use a fresh
   Worker name, private state and `--disposable-workers-dev`. Skip `boat new`
   and `--expect-environment`. Run the info/jq chain through `op init` and
   `op dry-run`. **Stop before key creation.** Never run `op boat-key`.
2. Use [step 2](../../docs/operations.md#2-install-bootstrap-and-publish-the-private-port)
   for transfer, install and bootstrap with this state's `runtime.json`.
   In place of each key-dependent `op boat-check`, check the current 0600
   `$holds` list and review both owner CLI reads below privately.
   Stop on a hold, uncertainty or insufficient lease. Leave 3773 unhosted.
   Replace step 2's final operator block with the commands below.

```bash
boat --org personal --no-update info "$machine" --json
boat --org personal --no-update limits --all --json
```

Each issuance runs these two Boat CLI v1.0.211 reads. Both must exit zero
with one JSON object. Info wraps `sandbox`. Limits are top-level. Optional `ok` must be
true and optional `type` must match `sandbox.info` or `limits.info`.
Require the pinned personal owner, labels, size and hostname, `snapshots: true`,
`health: "ok"`, no contradictory error, degradation or stop evidence, and
`ready`, `idle` or `running` with future `archiveAfter`. Boolean
`snapshotAvailable` may be false. Require `keepGoing.enabled=false` with
mode `fail` or `wallet`. Check `planIncluded.vmHoursRemaining`, its `periodEnd`
and any `subscriptionRemainingSeconds` cover the **whole remaining lease**.
Leave settings unchanged.

```bash
"${boat_cli[@]}" scp "$machine:/home/user/t3-stage/environment-id" "$work/environment-id" &&
chmod 0600 "$work/environment-id" &&
op pin "$work/environment-id" &&
( set -C; "${boat_cli[@]}" host "$machine" 8787 --private --localhost --json > "$work/port.json" ) &&
op port-import "$work/port.json" &&
op trial-bundle --holds "$holds"
```

`trial-bundle` checks authenticated private `GET /_t3/ready` for the pinned
UUID and 0.1.18. Success prints `{"ok":true}`. The string `BOAT_TRIAL_UNTIL`
is the earlier of lease expiry and issuance plus 30 minutes, truncated to
UTC milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`). Retry just `trial-bundle`
with the same state and checkout. It rechecks without moving the deadline
and fails at or after expiry or if the lease ends sooner. On nonzero exit,
never publish leftover files. Follow step 2 for a lost port receipt.

## Local Wrangler check

Use the same Wrangler in a fresh directory with an empty home and metrics
disabled. Keep the output private.

```bash
config="$state/edge/wrangler.toml"
check=$(mktemp -d "$work/check.XXXXXXXX") &&
( cd "$check" && env -i HOME="$check" TMPDIR="$check" PATH="$PATH" CI=1 \
    WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$check/wrangler.log" \
    wrangler deploy --dry-run --config "$config" --secrets-file "$state/secrets.json" \
    --outdir "$check/out" )
```

Expect `out/worker.js`, `INSTALLATION`, the pinned deadline and five hidden secrets
(`OWNER_KEY`, `OPERATOR_KEY`, `SESSION_KEY`, `RUNTIME_TOKEN`, `BOAT_PORT_AUTH`).
No `BOAT_API_KEY` binding may exist. This checks packaging only.

## Separate owner actions

**Deployment example only.** Stop unless the bundled Worker has independently
been verified to enforce the deadline without a Boat key. Recheck the
[account, unused name and existing subdomain](../../docs/operations.md#3-deploy-and-open-the-bookmark),
rerun `op trial-bundle --holds "$holds"` and the dry run, and get explicit
approval. This example publishes the workers.dev address immediately.

```bash
wr deploy --config "$config" --secrets-file "$state/secrets.json"
```

Verify the active version, bindings, sole origin, TLS and `op status` before
signing in with `$state/owner-key`. Repeat the holds and owner CLI checks
above in place of `op boat-check`, then use `"${boat_cli[@]}" ssh "$machine"`
and run only step 3's on-host pairing command with the approved workers.dev
origin. After issuance, `op` allows only `trial-bundle`, `dry-run`, `ready`, `status` and `pause`.

**Cleanup even after failure.** Expiry or a failed retry cannot remove a
deployment. Close clients, run `op pause` and confirm `op status` if deployed
and reachable. Follow step 3's disposable cleanup for the Worker, namespace,
private port, machine, snapshots and private files. There is no Boat API key
to revoke. Verify inventories before retrying uncertain actions.
