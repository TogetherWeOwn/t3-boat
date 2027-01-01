# Disposable bookmark without a Boat API key

Use synthetic data, an **already running**, isolated personal machine with
snapshots enabled, and an unused Worker on an existing approved workers.dev
subdomain. Use a reviewed Worker that enforces `BOAT_TRIAL_UNTIL`. A bundle
doesn't deploy anything or test the browser.

Start with the [disposable init example](README.md) in a fresh private
directory outside Git. Omit `--expect-environment` and never import a Boat
key. The runtime must already use this installation's `runtime.json` before
pinning. With the same absolute state path and caller-owned 0600 files, run

```bash
op() { product/operator/t3-boat-op --state "$state" "$@"; }
op pin /absolute/environment-id &&
op port-import /absolute/private-localhost-8787.json &&
op trial-bundle --holds /absolute/holds
```

Use the [normal UUID, private port receipt and hold list](../../docs/operations.md)
formats. Keep the holds file current, one ID per line with optional `#`
comments. Each issue checks holds and runs only these Boat commands through
the trusted owner CLI on `PATH`

```text
boat --org personal --no-update info ID --json
boat --org personal --no-update limits --all --json
```

Both must exit zero with one JSON object. Info wraps `sandbox`. Limits are
top-level. Optional `ok` must be true and optional `type` must match
`sandbox.info` or `limits.info` respectively. Errors block issuance.
The personal owner, exact labels, size and hostname must match. A running
machine may have no completed snapshot yet. Require `ready`, `idle` or
`running` with a future `archiveAfter`. Included time and period must cover
the **whole remaining lease**. Require `keepGoing.enabled=false` and mode
`fail` or `wallet`. No start, extension or settings change is attempted.
The authenticated private `GET /_t3/ready` must confirm the UUID and 0.1.18.

Success prints `{"ok":true}`. Use `edge/wrangler.toml`, `edge/src/` and
`secrets.json` under the state directory. The five secrets are `OWNER_KEY`,
`OPERATOR_KEY`, `SESSION_KEY`, `RUNTIME_TOKEN` and `BOAT_PORT_AUTH`. No
`BOAT_API_KEY` binding may exist. The plain string `BOAT_TRIAL_UNTIL` is the
earlier of lease expiry and issuance plus 30 minutes, truncated to UTC
milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`). Retries recheck and reuse that
first deadline. An expired deadline or shorter lease ending before it fails.
On failure, expect nonzero exit and a diagnostic on stderr. Do not publish
leftover files. A failed retry cannot revoke an existing deployment.

After separate owner-approved publication, open the exact pinned origin,
sign in with `owner-key` and pair through T3. An issued trial allows only
`trial-bundle`, `dry-run`, `ready`, `status` and `pause`. Use `op pause`
to end access early. There is no unpause, rotation or power control.
Use separate fresh state and a new Worker for production.
