# Operate T3 Code on Boat

This unofficial pre-release runs one owner's stock T3 Code v0.1.18 and stores
its data on a dedicated personal Linux x86-64 Boat machine. Bookmark the
Cloudflare Worker's HTTPS origin. Sign in and pair once per browser profile,
then return there to reopen a saved thread while both sessions remain valid.

- **First try.** Follow the [fixed bookmark trial](../product/operator/TRIAL.md)
  on an approved, already running host and an existing workers.dev subdomain.
  Stop before Boat key creation. The Worker has no Boat control key, fallback,
  wake, hold or renewal. Access lasts at most 30 minutes from issuance and
  ends sooner if the lease expires. Pause is permanent. Clean up even after
  failure. Automatic mode requires a fresh installation.
- **Automatic wake.** Start at [step 1](#1-reserve-the-installation-and-prepare-the-release)
  for production. The Worker uses a restricted Boat key to resume the machine
  and extend eligible leases. Verify Keep Going is disabled **and** extra
  starts are set to `fail`. Leaving the mode at `wallet` blocks both.

Use a reviewed checkout on a trusted Linux x86_64 operator machine.

- The [operator CLI](../product/operator/README.md) requires Python 3.9+.
  The steps below also use Bash, GNU core utilities, Git, curl, jq, the official
  Boat CLI v1.0.211, Node 22+ and Wrangler with `deploy --secrets-file`.
- Building both locked binaries requires stable Rust 1.88+ with Cargo and a
  native linker. Vault alone builds with Rust 1.87+.
- The [complete offline suite](compatibility.md#run-the-checks) requires
  Python 3.12+ with SQLite support, `sqlite3`, tar, npm and current stable
  Rust with rustfmt and Clippy. It needs no provider account.

Production requires an active Cloudflare zone you control and a custom hostname
free of conflicting DNS records and Workers routes. Keep operator files outside
Git, shell tracing, shared terminals and logs. Quiet work can outlast the lease.
Boat can archive at TTL expiry. There is no automatic idle stop or atomic
stop consent. You can set a [one-shot UTC wake](../product/edge/README.md#one-shot-operator-wake)
separately in automatic mode. It does not track stock task deadlines.

[Runtime](../product/runtime/README.md)
· [Edge](../product/edge/README.md) · [Vault](../product/vault/README.md)

### Optional disposable trial on workers.dev

This procedure tests **automatic wake with a restricted Boat key** only.
For the [fixed trial](../product/operator/TRIAL.md), reuse the account checks
and origin assignments below, then follow that guide's steps instead.

Use an existing owner-approved Cloudflare account on Workers Paid with an
explicit owner-approved trial budget, or an eligible existing Free account.
Check available quotas and SQLite Durable Object support. On Paid, monitor
usage and stop before reaching the budget. Use a fresh Worker and personal
Boat machine, a new private state directory and synthetic data. Keep production
credentials, repositories, conversations and provider sessions out of the test.

In Workers & Pages, match the account ID and its existing workers.dev
subdomain to the approved account. Check the Worker inventory for a name
collision and choose an unused name before setup. Stop if the subdomain
is missing, ownership is uncertain or registration is requested. Leave the
account plan, subdomain and shared settings unchanged.

For this test only, replace the four assignments from `origin` through
`origin_args` in step 1 with the following, using your verified values.
The account label is a single lowercase DNS label, separate from Boat's
`subdomain`. The only accepted URL in this example is
`https://t3-check-01.owner-test.workers.dev`.

```bash
account=0123456789abcdef0123456789abcdef
worker=t3-check-01
account_label=owner-test
origin="https://$worker.$account_label.workers.dev"
origin_args=(--disposable-workers-dev "$account_label")
```

Follow steps 1–3 with the same scoped keys and private port. Retry init
with identical arguments. Switching account, name, origin or mode requires
fresh state. Skip custom domain attachment and the production recovery
procedure. This address is tied to the Worker name.

## 1. Reserve the installation and prepare the release

On the operator machine, from the checkout root, set your actual hostname,
Cloudflare account ID and a new Worker name. Use a different Worker name for
each machine incarnation. Confirm in Cloudflare that the name is unused.
Run the commands in Bash, one step at a time, and stop on a failed check.

```bash
umask 077
origin=https://t3.example.com
account=0123456789abcdef0123456789abcdef
worker=t3-personal-01
origin_args=()
size=small
boat_cli=(boat --org personal --no-update)
repo="$PWD"
op_cli="$repo/product/operator/t3-boat-op"
install -d -m 0700 "$HOME/.local/state/t3-boat"
state="$HOME/.local/state/t3-boat/$worker"
holds="$HOME/.local/state/t3-boat/holds"
if [ ! -e "$holds" ]; then (set -C; : > "$holds"); fi
op() { "$op_cli" --state "$state" "$@"; }

work=$(mktemp -d /tmp/t3-boat-operator.XXXXXXXX)
wr() { (cd "$work" && wrangler "$@"); }
export CARGO_TARGET_DIR="$work/target"
cargo build --release --locked --manifest-path product/runtime/Cargo.toml
cargo build --release --locked --manifest-path product/vault/Cargo.toml
runtime="$CARGO_TARGET_DIR/release/t3-boat-runtime"
vault="$CARGO_TARGET_DIR/release/t3-boat-vault"
archive="$work/t3-0.1.18-linux-x64.tar.gz"
curl --fail --location --output "$archive" \
  https://github.com/pingdotgg/t3code/releases/download/v0.1.18/t3-0.1.18-linux-x64.tar.gz
printf '%s  %s\n' f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2 "$archive" |
  sha256sum --check
```

Sign in privately to the personal Boat wallet. In Billing, confirm that paid
continuation is off and extra starts are set to fail. Check the service's own
reservations and holds, including `~/.local/state/boat-clean/keep` if you use
it. Record applicable held sandbox IDs in `$holds`, one ID per line, with
optional `#` comments. Keep that caller-owned file at mode 0600. A missing,
unreadable, or ambiguous hold list blocks a write. Coordinate with anyone or
anything that can change the wallet, holds or sandbox. Keep snapshots enabled.
[Boat limits and billing](https://docs.boat.dev/limits.md)

If you already have the fresh dedicated machine, it must have exactly the
three labels below. Otherwise, check the label reservation and included
capacity, then separately approve one manual create. Read the actual machine
ID and subdomain from Boat. A failed or lost create reply requires a fresh
label lookup and provider confirmation before any further create. An ambiguous
result stays blocked.

```bash
"${boat_cli[@]}" list --all --label project=t3-boat --label task=personal-t3 \
  --label "t3-incarnation=$worker"
"${boat_cli[@]}" limits --all --json
# Approve one create only if the reservation is empty, the next start is $0,
# a slot and small/default capacity are available, each window has >= 3 starts,
# and both included VM time and period headroom exceed 35 minutes.
"${boat_cli[@]}" new --type "$size" --ttl 1800 --no-env --fail-fast \
  --label project=t3-boat --label task=personal-t3 --label "t3-incarnation=$worker"
```

Set `machine` and `subdomain` from the exact `boat info` result. Run the
following chain in the personal owner session. The CLI must exit successfully
and return one object containing `sandbox`. Its only optional fields are `ok`,
which must be boolean `true` when present, and `type`, which must be
`"sandbox.info"` when present. The operator still requires the raw Boat REST API
to return `ok` explicitly as boolean `true`.
Confirm the local hold lists and the current included capacity before key
issuance and each subsequent Boat write. Do not copy credentials to the VM
as environment variables.

```bash
machine=bx_23456789
subdomain=your-exact-boat-subdomain
"${boat_cli[@]}" info "$machine" --json > "$work/machine.json" &&
jq -e --slurp --arg id "$machine" --arg subdomain "$subdomain" --arg size "$size" --arg name "$worker" '
  select(length == 1) | .[0] |
  type == "object" and
  has("sandbox") and (keys - ["sandbox","ok","type"] == []) and
  ((has("ok") | not) or .ok == true) and
  ((has("type") | not) or .type == "sandbox.info") and
  (.sandbox | type == "object" and has("team") and .team == null and .access == "owner" and
    .id == $id and .type == $size and .subdomain == $subdomain and
    .labels == {project:"t3-boat",task:"personal-t3","t3-incarnation":$name})
' "$work/machine.json" > /dev/null &&
op init --origin "$origin" --machine "$machine" --subdomain "$subdomain" \
  --size "$size" --worker "$worker" --account "$account" "${origin_args[@]}" &&
op dry-run
```

Key creation requires a personal Boat owner session with `account.admin`.
On HTTP 403, stop, verify the personal wallet and active identity, and have
the owner authenticate with that permission. Check the key inventory before
retrying with fresh receipt paths. Never give the Worker `account.admin` or
substitute a broad key.

With the wallet and machine checks confirmed, issue one 30-day scoped key.
The Worker needs sandbox read, resume, TTL update and account limits read.
Keep the issue receipt privately and track the key ID, scope and expiry in
Boat's inventory. Reconcile a lost issue reply by exact key name in that
inventory. Retire a confirmed inaccessible orphan before reissuing.

```bash
key_name="$worker-edge-01"
"${boat_cli[@]}" limits --all --json
# Confirm the limits and holds before running the issuance block.
(
  set -C
  "${boat_cli[@]}" api-key create "$key_name" --sandbox "$machine" \
    --actions sandbox.read,sandbox.resume,sandbox.update,account.read --ttl 30d --json \
    > "$work/key-issued.json" &&
  jq -er --arg id "$machine" '
    select(.apiKey.scope |
      .restriction == "limited" and .sandboxes == [$id] and
      (.actions | sort) == ["account.read","sandbox.read","sandbox.resume","sandbox.update"] and
      (.expiresAt | type) == "string") |
    .secret | strings | select(startswith("boat_"))' \
    "$work/key-issued.json" > "$work/boat-api-key"
) &&
op boat-key "$work/boat-api-key" &&
op boat-check running --holds "$holds"
```

If your trusted Boat CLI presents the secret through a different interface,
confirm the same key's scope and expiry in the inventory and save only the raw
`boat_…` secret in a caller-owned mode-0600 file for `boat-key`. Use a private
editor or a silent shell read with tracing off. The state already holds four
independent OS-generated 32-byte keys. `runtime.json` exists before bootstrap.
Keep a protected, recoverable copy of the state and configuration outside the
data disk. [Boat CLI and key scope](https://docs.boat.dev/cli-reference.md#boat-api-key)

## 2. Install, bootstrap and publish the private port

Use the trusted CLI's SSH connection. Confirm the machine and its SSH identity.
Use `boat-check running` immediately before the transfer, host changes, and
port registration. The check matches the exact personal owner, labels, size
and private hostname, the local holds file, and at least 1,200 seconds of
included VM time and period headroom. It makes read-only HTTPS requests. If
the remaining *machine lease* is too short for the next step, check Boat's
actual expiry. After reconciling outstanding writes and capacity, use the
provider's approved extend-only control or wait for a stable archived snapshot
and follow the manual resume instructions below. If extending through the
Boat CLI, `boat extend ID --ttl 900` sets the remaining lease to 900 seconds.
Use it only with less than 900 seconds left, a confirmed running check and
exclusive control of that lease. Inspect Boat's expiry after the command.

```bash
op boat-check running --holds "$holds"
"${boat_cli[@]}" ssh "$machine" 'umask 077; install -d -m 0700 "$HOME/t3-stage"'
"${boat_cli[@]}" scp --recursive "$repo/deploy/runtime" "$machine:/home/user/t3-stage/"
"${boat_cli[@]}" scp "$runtime" "$machine:/home/user/t3-stage/t3-boat-runtime"
"${boat_cli[@]}" scp "$vault" "$machine:/home/user/t3-stage/t3-boat-vault"
"${boat_cli[@]}" scp "$archive" "$machine:/home/user/t3-stage/t3-0.1.18-linux-x64.tar.gz"
"${boat_cli[@]}" scp "$state/runtime.json" "$machine:/home/user/t3-stage/runtime.json"
op boat-check running --holds "$holds"
"${boat_cli[@]}" ssh "$machine"
```

On the Boat machine, confirm the [runtime prerequisites](../product/runtime/README.md#install-and-bootstrap),
including systemd and Python 3. Before the relay starts, the startup check
requires an authenticated local workspace read as `t3-app`. If it fails,
keep the port closed and follow [startup and recovery](../product/runtime/README.md#startup-and-recovery).

Install the pinned release and stage the runtime config.
The link publishes the complete file without replacing an existing config.
A different existing config calls for investigation. Bootstrap reuses its
root-owned pin and verifies the live stock descriptor on retry.

```bash
umask 077
cd "$HOME/t3-stage"
chmod u+x t3-boat-runtime t3-boat-vault runtime/install.sh
sudo ./runtime/install.sh install "$PWD/t3-boat-runtime" "$PWD/t3-0.1.18-linux-x64.tar.gz"
sudo install -m 0755 t3-boat-vault /opt/t3-boat/t3-boat-vault
sudo bash -ec '
  dst=/etc/t3-boat/runtime.json
  if ! test -e "$dst" && ! test -L "$dst"; then
    tmp=$(mktemp /etc/t3-boat/.runtime.XXXXXXXX)
    trap '\''rm -f -- "$tmp"'\'' EXIT
    install -m 0600 -- "$1" "$tmp"
    sync -f "$tmp"
    ln -T -- "$tmp" "$dst"
    sync -f /etc/t3-boat
  fi
  test ! -L "$dst"
  test "$(stat -c "%u:%g:%a" "$dst")" = 0:0:600
  cmp -s -- "$1" "$dst"
' _ "$PWD/runtime.json" &&
  sudo ./runtime/install.sh bootstrap
sudo install -m 0600 -o "$(id -u)" -g "$(id -g)" /etc/t3-boat/environment-id "$PWD/environment-id"
sudo ss -ltn '( sport = :3773 or sport = :8787 )'
host list
exit
```

Confirm both listeners are loopback-only and no T3 port is already public.
On the operator machine, acquire the private localhost hosting receipt for
8787. Boat documents that the protected URL's `_token` is the same raw value
API clients send in the `_port_auth` cookie. On the exact pinned HTTPS origin,
`port-import` accepts `?_token=<opaque>` with an optional single
`&_generation=1` suffix (zero or a positive decimal without leading zeros).
Only the decoded token becomes the cookie value. Keep the receipt private.
Importing the same token again is safe, even if the generation changes.
Keep port 3773 unhosted. If the registration reply is lost, check
`host list` via SSH for `8787 (gated) (localhost)` and the absence of 3773.
Reissue only the confirmed private localhost registration to a fresh receipt
path. Boat documents that this preserves the token. If the observed settings
differ, resolve them in Boat before proceeding.
[Boat host CLI](https://docs.boat.dev/hosting/host-cli.md) · [Boat cookie contract](https://docs.boat.dev/hosting.md#who-can-open-a-protected-url)

```bash
"${boat_cli[@]}" scp "$machine:/home/user/t3-stage/environment-id" "$work/environment-id" &&
chmod 0600 "$work/environment-id" &&
op pin "$work/environment-id" &&
op boat-check running --holds "$holds" &&
( set -C; "${boat_cli[@]}" host "$machine" 8787 --private --localhost --json > "$work/port.json" ) &&
op port-import "$work/port.json" &&
op ready &&
op bundle
```

A successful `ready` authenticates to the private runtime and matches its
0.1.18 version and pinned UUID. A redirect, wrong identity, invalid body or
failed request blocks the check. It makes no Boat lifecycle call.

## 3. Deploy and open the bookmark

The private directory `$state/edge` contains the shipped Wrangler template
and ES modules. `$state/secrets.json` is the JSON bulk secret file. The
production custom domain is attached separately. Verify the generated name,
account ID and single `PUBLIC_ORIGIN`. Production keeps `workers_dev = false`.
Disposable acceptance sets `workers_dev = true` and **deploy publishes that
address immediately**. Both require `preview_urls = false`. Disable edge
caching for the production hostname. Before any owner-approved deploy,
require successful `op ready` and Wrangler dry run. Match the account ID in
`wr whoami` to the generated config and, for the trial, verify the existing
workers.dev subdomain again in that account. Recheck name availability
before the first deploy. Stop on any collision, mismatch or registration prompt.

```bash
config="$state/edge/wrangler.toml"
export WRANGLER_SEND_METRICS=false
wr deploy --dry-run --config "$config" --secrets-file "$state/secrets.json" \
  --outdir "$work/worker-build"
# Approve the deploy for this exact account and unused Worker name.
wr deploy --config "$config" --secrets-file "$state/secrets.json"
```

If deployment is uncertain, inspect the exact Worker, active version, six
secret binding names and SQLite `INSTALLATION` binding in Cloudflare. Resolve
the result before issuing another deploy. For disposable acceptance, verify
the sole trigger is the exact workers.dev origin, previews are off and TLS
is ready before sending any key. For production, in **Workers & Pages**, select the
Worker, then **Settings → Domains & Routes → Add → Custom Domain**. Enter the
host part of `$origin` and wait for TLS. Confirm this exact service owns the
hostname and no preview or default hostname is exposed.
[Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
· [Wrangler deploy](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy)

```bash
curl --fail --silent --show-error "$origin/_t3/status"
op status
op boat-check activate --holds "$holds"
```

The public health check only identifies the gateway. Authenticated status
reads the stored observation and never wakes the machine. Keep the owner key
private until these checks pass. Use a private editor or password manager to
copy `$state/owner-key` to the browser. Confirm an anonymous visit shows the
gateway login. Sign in, then create a stock pairing link on the running host
using the exact public origin. Use the private owner terminal and open the
short-lived link directly in the same browser profile. Leave pairing output
out of logs and chat. Start from `/` so `t3-app` needs no access to private
staging directories. Leave their permissions unchanged.

```bash
op boat-check running --holds "$holds"
"${boat_cli[@]}" ssh "$machine"
```

On Boat, substitute the exact approved bookmark origin for `https://t3.example.com`.

```bash
(
  cd / &&
  sudo -u t3-app env HOME=/srv/t3-boat/data T3CODE_HOME=/srv/t3-boat/data/.t3 \
    /opt/t3-boat/t3-0.1.18/t3 auth pairing create \
    --base-url https://t3.example.com --ttl 5m --label "Owner browser"
)
```

Bookmark the origin without credentials or pairing fragments. Open a test
workspace, make a disposable change, reload, and confirm the same workspace
and thread, including a streaming response after reconnect. On a subsequent
naturally archived lease, confirm an anonymous visit leaves Boat archived
and one signed-in document visit gets back to the same usable thread. If the
browser requires it, click **Retry** once. Check Boat's period history for the
single new period. A ready VM alone is insufficient.

**Disposable cleanup, including failed tests.** Close clients, pause and
confirm status if reachable. Check holds, machine identity and the issued
key ID in Boat's inventory. Revoke that test key and verify its removal
using the retirement commands below. Verify the account and deployed Worker
identity before removing only the trial Worker, bindings and trial Durable
Object namespace. Confirm their removal in the dashboard and that the URL
no longer serves the app. Revoke any trial-only Cloudflare token. Leave the
account subdomain and other Workers intact. With owner approval, remove
the private port and disposable machine, including snapshots. Confirm
provider inventories before discarding receipts.
Clear the test browser profile, pairing links, staged files and private test
state including all key copies. Resolve uncertain outcomes by readback before
retrying cleanup.

## Pause, resume and diagnose

For [Cloudflare error 1010 on workers.dev](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/#requests-to-pages-projects-or-workersdev), verify that the operator sends `User-Agent: t3-boat-op/0.1`.

```bash
op status
# Review the owner lease page at /_t3/lease before pausing for maintenance.
op pause
op status
op unpause --holds "$holds"
```

`pause` and `unpause` target the committed operator endpoints. They first read
the state, send at most one POST, and read back once if the POST result is
uncertain. Before retrying an unconfirmed change, use `status` and reconcile
the maintenance plan. Unpause checks the live Boat identity, holds and
included capacity before enabling visits. Unpause itself sends no Boat write
and no wake. Pause zeros the hold and activity windows and blocks new
admissions. For maintenance, resolve live holds and in-flight work first.
Pause can leave admitted requests and idle WebSockets alive. Fence the guest
services and other writers for a backup or cutover.

For an [automatic one-shot wake](../product/edge/README.md#one-shot-operator-wake),
read `op wake-status` and use the reviewed revision with
`op wake-set "$utc" --revision "$revision" --holds "$holds"` or
`op wake-cancel --revision "$revision"`. Pause disarms a pending wake and
unpause leaves it disarmed. Starting a stopped host requests a **15-minute
TTL**. A running lease may expire sooner. Manage the job separately in T3.

Before any manual Boat write, verify the personal wallet, exact labels,
current included capacity and all holds. The deployed Worker has no access to
the operator's local hold file or the labels in this runbook. Its own Boat
write gates use machine identity, personal ownership and included limits.
Keep the gateway paused when a hold forbids its lifecycle actions or a change
to machine identity, capacity policy or access is in progress. Coordinate any
external holds with a confirmed gateway pause before placing them. The scoped
key and exclusive personal machine ownership are part of this procedure.

For `starting`, `resume-unconfirmed`, `limits` or `unavailable`, check exact
`boat info`, periods, the personal limits and if running, `op ready`. Resolve
the prior action through Boat before manually resuming. For an explicitly
approved manual resume, keep the Worker paused, check a completed archived
snapshot and included capacity, then issue one resume. If its result is lost,
inspect the exact Boat ID, periods and live private readiness. Probe a running
machine before unpausing. Do not replay an app POST after a lost response
until its outcome is known.

```bash
op pause
op boat-check start --holds "$holds"
"${boat_cli[@]}" resume "$machine" --ttl 900
# After Boat confirms it is running
op boat-check running --holds "$holds"
op ready
op unpause --holds "$holds"
```

An explicit hold in the owner's lease page permits renewal of an observed
ready lease for up to 30 minutes. Use it for quiet work. TTL expiry remains
possible. The operator provides no unattended sleep or direct Android wake.

## Export and verify an independent backup

Work with a recent verified pin before anything that might retire the
machine. The backup covers the full fenced `/srv/t3-boat/data` tree. Configure
an independent operator-controlled archive store and a separately recoverable
Vault identity. Keep both off the Boat data disk. The guest vault is scratch
used for capture and the immediate parent. The operator's independent copy
and `backup.json` are authoritative. Treat the guest's account ID and the
numeric T3 service UID/GID as private installation records.

On the Linux operator machine, prepare the independent archive directory and
the separate key directory. Vault binds the absolute path inside the archive,
so even verify needs the canonical `/srv/t3-boat` parent on the verifier.
Create it if absent. For a new lineage, run `keygen` once. If its result is
lost, preserve the existing mode-0600 identity and use it to verify the first
generation. Back up the identity separately before the first capture.

```bash
vault_dir="$HOME/.local/share/t3-boat-vault/$worker"
key_dir="$HOME/.local/state/t3-boat-vault-keys"
install -d -m 0700 "$vault_dir" "$key_dir"
key="$key_dir/$worker.agekey"
if [ ! -d /srv/t3-boat ]; then sudo install -d -m 0755 /srv/t3-boat; fi
"$vault" keygen --data-root /srv/t3-boat/data --vault-dir "$vault_dir" --key "$key"
op boat-check running --holds "$holds"
"${boat_cli[@]}" scp "$key" "$machine:/home/user/t3-stage/capture.agekey"
"${boat_cli[@]}" ssh "$machine" '
  sudo install -d -m 0700 /root/t3-vault/artifacts /root/t3-vault/keys
  sudo install -m 0600 "$HOME/t3-stage/capture.agekey" /root/t3-vault/keys/capture.agekey
'
```

When the owner has finished work, check the lease, holds and free space,
close the browser and agents, pause, and confirm via `op status`. Before
disabling services, inspect any admitted sockets, jobs and filesystem
writers. Finish or drain them with the owner's explicit approval. Keep the
pause and writer fence throughout capture and independent verification. An
unresolved writer or hold vetoes the capture. The following service action
is manual and is separate from any provider sleep.

```bash
op boat-check running --holds "$holds"
op pause
op status
"${boat_cli[@]}" ssh "$machine"
# On Boat. Approve downtime before disabling the services through a reboot.
sudo systemctl disable --now t3-boat-runtime.service t3-boat-app.service
sudo systemctl show -p ActiveState -p UnitFileState -p MainPID \
  t3-boat-runtime.service t3-boat-app.service
sudo ss -ltn '( sport = :3773 or sport = :8787 )'
id t3-app
```

Confirm `inactive`, `disabled`, `MainPID=0`, no listeners and no remaining
writers. Save the original numeric UID/GID privately for restore. For
generation 1, set `generation=1` and leave `parent` empty. For the next
generation, use the operator's previous **accepted** receipt, not a listing
of the guest vault. Copy the accepted generation number plus one and its
`sha256` into the guest shell. The prior ciphertext must still be in the
guest vault with its original filename and mode 0400.

```bash
# On Boat, with the fence confirmed and held
umask 077
generation=1
parent=
capture="$HOME/t3-stage/capture-$generation"
install -d -m 0700 "$capture"
parent_arg=()
if [ -n "$parent" ]; then parent_arg=(--parent-sha256 "$parent"); fi
receipt_tmp=$(mktemp "$capture/.receipt.XXXXXXXX")
sudo /opt/t3-boat/t3-boat-vault snapshot --data-root /srv/t3-boat/data \
  --vault-dir /root/t3-vault/artifacts --key /root/t3-vault/keys/capture.agekey \
  --quiesced --generation "$generation" "${parent_arg[@]}" > "$receipt_tmp" &&
  mv -T -- "$receipt_tmp" "$capture/receipt.json" &&
  sudo install -m 0400 -o "$(id -u)" -g "$(id -g)" \
    "/root/t3-vault/artifacts/$generation.tar.age" "$capture/$generation.tar.age"
exit
```

If capture succeeded but the reply vanished, confirm the fence and retry the
same generation and same parent against the identical tree. Vault returns the
original receipt for that retry. If the tree changed, keep the previous
accepted pin and resolve the conflicting generation before proceeding. Never
advance a backup pin on a reported copy alone. After an interrupted local
export, use `verify-backup` and compare the accepted generation before retrying.

```bash
# Operator shell. Set generation to the one captured above.
generation=1
incoming=$(mktemp -d "$vault_dir/.incoming.XXXXXXXX")
"${boat_cli[@]}" scp "$machine:/home/user/t3-stage/capture-$generation/$generation.tar.age" \
  "$incoming/$generation.tar.age"
"${boat_cli[@]}" scp "$machine:/home/user/t3-stage/capture-$generation/receipt.json" \
  "$incoming/receipt.json"
chmod 0400 "$incoming/$generation.tar.age"
chmod 0600 "$incoming/receipt.json"
sync -f "$incoming"
# Same filesystem. -n preserves any existing artifact for this number.
mv -nT -- "$incoming/$generation.tar.age" "$vault_dir/$generation.tar.age"
op export --vault-cli "$vault" --vault-dir "$vault_dir" --key "$key" --receipt "$incoming/receipt.json"
op verify-backup --vault-cli "$vault" --vault-dir "$vault_dir" --key "$key"
```

`export` and `verify-backup` require the T3 environment ID inside the
authenticated archive to match the operator's installation pin. A missing
or different identity leaves the accepted generation unchanged.
`export` also compares the full receipt and syncs the artifact
and vault directory before replacing the private accepted pin. The same
verified receipt can be accepted again. A different receipt at the same
generation, a gap, a bad parent, or a failed readback leaves the prior pin
in place. A bad unaccepted file at the target number requires manual review
and quarantine before repeating the transfer. Keep older generations, their
receipts, and a separate protected copy of the latest `backup.json`, the
environment ID and ownership record. Use just one operator state to accept
generations for this lineage.

For ordinary maintenance, after verifying the backup, check that Boat is
still running, explicitly re-enable the installation via bootstrap and check
readiness before unpausing. If Boat archived mid-maintenance, leave the Worker
paused, review capture and service state, then use the manual resume steps
through `boat-check running` before bootstrapping.

```bash
op boat-check running --holds "$holds"
"${boat_cli[@]}" ssh "$machine" 'sudo "$HOME/t3-stage/runtime/install.sh" bootstrap'
op ready
op unpause --holds "$holds"
```

## Rotate access while archived

Arrange an approved maintenance window. Resolve holds and close sessions.
Pause, observe the pause, and let Boat archive after work is finished. Check
the exact Boat machine has a usable archived snapshot and the latest
independent backup verifies. `boat-check archived` reads ownership and
snapshot state without a capacity or wake action. Before any Boat key issue
or retirement, separately review the personal wallet, included capacity,
exact labels and all applicable holds.

Rotate the owner, operator and session keys together. To rotate the Boat API
key too, issue a **second** same-scope key as in setup, save its raw secret in
a new mode-0600 file, and supply `--boat-key-file "$new_key"` to
`rotate-stage`. Keep the old provider key valid until the new version is
confirmed. Avoid Boat's in-place key rotation, which immediately retires the
old credential. The port token and runtime token stay valid for this host.
If either is exposed, keep the Worker paused and use a fenced replacement
with a new private port and runtime token. Revoke the exposed port by
approved provider action once the old writer is isolated.

```bash
op pause
op boat-check archived --holds "$holds"
rotation=access-02
op rotate-stage --id "$rotation" --holds "$holds"
# For simultaneous Boat API key renewal, include --boat-key-file on the stage command.
wr deployments list --config "$config"
wr versions upload --config "$config" --secrets-file "$state/secrets-next.json"
# Set from the confirmed provider receipts. Keep both IDs privately.
old_version=replace_with_active_version_id
new_version=replace_with_uploaded_version_id
wr versions deploy --config "$config" "$new_version@100%"
op rotate-finish --id "$rotation" --holds "$holds"
op status
```

Confirm the same Worker, hostname and namespace, with the candidate version
at 100%. For a lost upload or rollout reply, inspect Cloudflare versions and
deployments before taking another action. Repeating `rotate-stage` with the
same ID and proposed key reproduces the same bulk file. Finish reads the
paused Worker using the new operator key, checks the old operator key is
rejected, and tests both owner login keys without following the login
redirect. The successful finish adopts the new local files. Old gateway
cookies are invalidated. To verify before unpausing, reload `/_t3/lease` in a
browser profile with the old cookie. It should show the login prompt. Sign in
with the new owner key and confirm the lease page shows the pause. Stock T3
sessions are separate and must be revoked in T3 when needed. If you also
rotated the Boat API key, confirm its readback and scope, and explicitly
retire the previous key after a wallet, identity and hold check. Inspect
the inventory afterward. Leave the machine archived and paused, or run
`op unpause --holds "$holds"` after a fresh capacity and holds check.

```bash
"${boat_cli[@]}" limits --all --json
op boat-check archived --holds "$holds"
old_api_key_id=replace_with_the_previous_issued_key_id
"${boat_cli[@]}" api-key list --all --json > "$work/keys-before-retirement.json"
# Approve retirement for the exact old key ID after confirming the inventory.
"${boat_cli[@]}" api-key revoke "$old_api_key_id"
"${boat_cli[@]}" api-key list --all --json > "$work/keys-after-retirement.json"
```

Before finish, to roll back a candidate version, keep the machine archived
and the Worker paused, restore the previous full version, verify it in the
provider, then reconcile the local journal. A later rotation needs a fresh ID.
After a confirmed rotation and retirement, restore service with valid
current credentials. Do not reactivate retired credentials.

```bash
wr versions deploy --config "$config" "$old_version@100%"
op rotate-finish --id "$rotation" --holds "$holds" --rollback
op status
```

## Recover onto a replacement at the same bookmark

1. **Isolate the old writer.** Freeze cutover work and confirm the old Worker
   is paused. Close clients, drain jobs, and disable the old app and runtime
   services as in export when the guest is reachable. Keep them disabled
   through reboot. End guest writer jobs and close alternate ingress.
   If the old machine is archived or unavailable, confirm its provider state
   and that owner access, other credentials, external automation and the
   old Worker cannot resume or write to it during cutover. Remove or disable
   independent wake paths through approved controls. Do not wake the old
   machine merely to check it. If isolation is uncertain, keep both sides
   fenced. Preserve the old disk, state, Worker, namespace and receipts.
2. **Verify the pin on the operator machine.** Use the independently
   recovered old state, identity and ciphertext. Confirm the expected data
   path and environment ID. If this is a loss event, identify acknowledged
   writes after the latest accepted generation and account for their loss.
   Record the old numeric T3 service UID/GID and review the recovery scope.

   ```bash
   old_state="$state"
   old_machine="$machine"
   old_worker="$worker"
   "$op_cli" --state "$old_state" verify-backup --vault-cli "$vault" --vault-dir "$vault_dir" --key "$key"
   generation=$(jq -er '.receipt.generation' "$old_state/backup.json")
   sha=$(jq -er '.receipt.sha256' "$old_state/backup.json")
   jq -e --rawfile id "$old_state/environment-id" \
     '.environmentId + "\n" == $id and .dataRoot == "/srv/t3-boat/data"' "$old_state/backup.json" >/dev/null
   ```

3. **Stage a fresh incarnation.** Repeat the reservation, personal wallet,
   labels and holds checks from setup with a new Worker name and a clean,
   approved Boat machine. Keep `origin` and `account`. Set `worker`, `state`,
   `machine`, `subdomain` and `size` to the new values. Use a fresh private
   `work` staging directory or new input filenames to preserve prior
   evidence. Keep the previously built reviewed `runtime`, `vault` and
   `archive` paths. Check the fresh machine's lineage labels and issue
   its own scoped key. Stage the runtime inputs and run the installer
   **through install only**, with no bootstrap and no port hosting yet.

   ```bash
   op init --origin "$origin" --machine "$machine" --subdomain "$subdomain" \
     --size "$size" --worker "$worker" --account "$account" \
     --expect-environment "$old_state/environment-id"
   # Run the setup's scoped key import, boat-check running, file transfer and
   # install steps through the protected runtime.json publication. Defer bootstrap.
   ```

4. **Restore while the replacement is offline from clients.** Transfer the
   ciphertext, trusted pin, key and source environment ID over the private
   SSH connection. Check included capacity and holds before the transfer
   and guest changes. The replacement needs the original absolute path
   and enough local space for the staged tree. Protect the original data
   and any existing recovery tree.

   ```bash
   op boat-check running --holds "$holds"
   "${boat_cli[@]}" scp "$vault_dir/$generation.tar.age" "$machine:/home/user/t3-stage/"
   "${boat_cli[@]}" scp "$old_state/backup.json" "$machine:/home/user/t3-stage/accepted-backup.json"
   "${boat_cli[@]}" scp "$key" "$machine:/home/user/t3-stage/restore.agekey"
   "${boat_cli[@]}" scp "$old_state/environment-id" "$machine:/home/user/t3-stage/source-environment-id"
   op boat-check running --holds "$holds"
   "${boat_cli[@]}" ssh "$machine"
   ```

   On the replacement, verify that both services are inactive and disabled,
   and no T3 port is hosted. Compare `id t3-app` with the original UID/GID.
   If numeric ownership differs, stop here and have the dedicated identity
   corrected before restore. Use the exact source pin and bind it as a
   root-only file before bootstrap. On an interrupted restore, inspect both
   paths. With the writer fence intact, move an unconfirmed published tree
   to a **new** sibling name and retry from the accepted generation. Reuse an
   already verified restored tree without running restore over it.

   ```bash
   umask 077
   cd "$HOME/t3-stage"
   sudo systemctl show -p ActiveState -p UnitFileState -p MainPID \
     t3-boat-runtime.service t3-boat-app.service
   host list
   id t3-app
   generation=$(jq -er '.receipt.generation' accepted-backup.json)
   sha=$(jq -er '.receipt.sha256' accepted-backup.json)
   jq -e --rawfile id source-environment-id \
     '.environmentId + "\n" == $id and .dataRoot == "/srv/t3-boat/data"' accepted-backup.json >/dev/null
   sudo install -d -m 0700 /root/t3-restore/artifacts /root/t3-restore/keys
   sudo install -m 0400 "$generation.tar.age" "/root/t3-restore/artifacts/$generation.tar.age"
   sudo install -m 0600 restore.agekey /root/t3-restore/keys/restore.agekey
   restore_args=(--data-root /srv/t3-boat/data --vault-dir /root/t3-restore/artifacts
     --key /root/t3-restore/keys/restore.agekey --generation "$generation" --sha256 "$sha"
     --expect-environment "$(cat source-environment-id)")
   sudo /opt/t3-boat/t3-boat-vault verify "${restore_args[@]}"
   # Inspect and confirm the installer's empty data tree before moving it aside.
   sudo find /srv/t3-boat/data -mindepth 1 -maxdepth 2 -ls
   sudo test ! -e /srv/t3-boat/data.before-restore &&
     sudo mv -T /srv/t3-boat/data /srv/t3-boat/data.before-restore &&
     sudo /opt/t3-boat/t3-boat-vault restore "${restore_args[@]}"
   # Continue only when restore succeeded and you verified the restored ownership.
   sudo stat -c '%u:%g:%a' /srv/t3-boat/data /srv/t3-boat/data/.t3 /srv/t3-boat/data/projects
   sudo test ! -L /etc/t3-boat/environment-id &&
     (sudo test -e /etc/t3-boat/environment-id ||
       sudo install -m 0600 -o root -g root source-environment-id /etc/t3-boat/environment-id) &&
     sudo cmp -s source-environment-id /etc/t3-boat/environment-id &&
     sudo ./runtime/install.sh bootstrap
   sudo install -m 0600 -o "$(id -u)" -g "$(id -g)" /etc/t3-boat/environment-id "$PWD/environment-id"
   exit
   ```

5. **Verify before moving the bookmark.** Repeat the setup's environment pin,
   private port registration, `op ready`, `op bundle`, Wrangler dry run and
   approved deploy for the **new Worker name**. The different Worker gets a
   fresh SQLite namespace even though the T3 environment ID is the same.
   The new private runtime must report the original environment ID. Inspect
   Cloudflare bindings and verify the replacement has no public trigger
   yet. Confirm the original writer remains isolated. The replacement
   starts with new gateway keys; keep the new owner key private until
   Cloudflare's mapping and the operator status are confirmed.

6. **Move one hostname.** Approve the routing change in Cloudflare. Using
   **Workers & Pages → old Worker → Settings → Domains & Routes**, remove
   the exact custom domain only, then use **new Worker → Settings → Domains
   & Routes → Add → Custom Domain** to attach the same hostname. This
   dashboard handoff may have a short gap. Cloudflare also documents a
   single API reassignment with `override_existing_origin: true`. Inspect
   the hostname's owner before retrying an uncertain handoff. Preserve
   both Worker services and their namespaces.

   ```bash
   config="$state/edge/wrangler.toml"
   curl --fail --silent --show-error "$origin/_t3/status"
   op pause
   op status
   op boat-check activate --holds "$holds"
   op ready
   # After the old writer and the new deployment are confirmed
   op unpause --holds "$holds"
   ```

   Sign in with the new owner key. Pair if stock T3 asks. Verify the same
   bookmark, original thread, attachment contents, Git staged/unstaged,
   untracked changes and linked worktrees that were present at the pinned
   generation. Confirm the expected absence of any deliberately excluded
   later write. Make and independently read back a disposable new write.
   Start a fresh backup lineage in a new independent vault directory and
   keep the previous verified lineage and identity available.

7. **Rollback has a write boundary.** If the new host has accepted writes
   that must survive, first quiesce it and take a verified export. Plan a
   restore of that new pin onto an isolated writer before routing back.
   If no replacement writes need to survive and the original remains safe,
   `op pause` using the replacement state, close clients, and fence its
   guest units and other writers as above. Reattach the same custom domain
   to the old Worker, retaining its original namespace and pin. Switch the
   shell back to `state="$old_state"`, `machine="$old_machine"` and
   `worker="$old_worker"`. Confirm old authenticated status is still paused.
   Explicitly clear any relevant holds with the owner, verify included
   capacity, manually resume if necessary, bootstrap the old pinned host,
   run `op ready` and `op unpause --holds "$holds"`, and confirm the old
   workspace at the bookmark. Keep the replacement fenced. Retire
   superseded provider keys only after the rollback window closes or after
   arranging approved replacements for the rollback path.

   ```bash
   # Replacement, after resolving admitted work and approving the writer fence
   op pause
   op boat-check running --holds "$holds"
   "${boat_cli[@]}" ssh "$machine" \
     'sudo systemctl disable --now t3-boat-runtime.service t3-boat-app.service'
   # Verify both units are inactive and disabled and that other writers are fenced.
   # Move the hostname in Cloudflare before continuing.
   state="$old_state"
   machine="$old_machine"
   worker="$old_worker"
   config="$state/edge/wrangler.toml"
   op status
   # If archived, approve and issue one checked resume as described above.
   op boat-check running --holds "$holds"
   "${boat_cli[@]}" ssh "$machine" 'sudo "$HOME/t3-stage/runtime/install.sh" bootstrap'
   op ready
   op unpause --holds "$holds"
   ```
