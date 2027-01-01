# Stock T3 Code compatibility

The P01 baseline pins stock T3 Code v0.1.18 at source revision
`54edf6af83e72fefa86c2977afdd762b9075101c`. The runtime probe uses the official
`t3-0.1.18-linux-x64.tar.gz` release with SHA-256
`f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`.
[Upstream source](https://github.com/pingdotgg/t3code/tree/54edf6af83e72fefa86c2977afdd762b9075101c)
[Official release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18)

## Run the checks

Use the root of the checkout or extracted source archive. The offline probes
need Linux x86_64, Bash, Python 3.12+, Git and writable `/tmp`. For the complete
suite, add GNU core utilities and tar, jq, Python SQLite support, the `sqlite3`
CLI, Node.js 22+ with npm, and current stable Rust with Cargo, rustfmt, Clippy
and a native linker. The files suite uses `/usr/bin/python3`. Use a local
[Vault-compatible filesystem](../product/vault/README.md) and allow loopback
and Unix sockets. Cargo and npm may need network access for locked dependencies.

The locked runtime builds with Rust 1.88+ (ICU 2.4) and Vault with 1.87+.
Use current stable for the full suite. Clippy 1.88 rejects an existing
expression in `product/runtime/src/proxy.rs` under `-D warnings`.

```sh
scripts/check-product
scripts/check-probes
```

`check-product` runs the offline probe suites and checks any product packages
present in the source tree. CI runs it on pushes to `main` and pull requests.
It requires at least one offline suite under `probes/*/test_offline.py`.
Each discovered `product/*/Cargo.toml` requires a sibling `Cargo.lock`.
If the source root has its own `.git` directory or worktree file, the lockfile
must also exist in `HEAD`. An archive ignores any enclosing repository.
`check-product` runs Cargo format checks, locked tests and locked Clippy on all targets
with warnings denied. If `product/edge/package.json` exists, it uses Node 22+
and runs `npm ci --ignore-scripts` followed by `npm test` in a temporary copy.
When present, the three browser unit tests run with
`node --test product/acceptance/browser/browser.test.mjs` on Node 22+.
They import the Edge protocol module and need no npm install, Chromium or
live installation. The suite also runs executable
`scripts/test-*` checks from the source root.

When `product/vault/Cargo.toml` is present, `check-product` requires
`scripts/test-operator` and builds `t3-boat-vault` with `cargo build --locked`
in the same temporary target directory as the vault tests. The operator
suite uses that binary to retry a snapshot and export,
reject an archive from a different environment without changing the accepted
receipt, and restore the accepted generation.

`check-product` ignores inherited `T3_OPERATOR_VAULT` and `T3_OPERATOR_WRANGLER`
settings. For a standalone `scripts/test-operator` run, set `T3_OPERATOR_VAULT`
to the absolute path of a built vault to include the backup drill. The optional
Wrangler dry run is separate and requires a trusted local executable.

```sh
T3_OPERATOR_WRANGLER=/absolute/path/to/wrangler scripts/test-operator OperatorTest.test_wrangler_dry_run
```

The live probe is an explicit opt-in on a Linux x86_64 machine with Python
3.12+, Git with `worktree add --orphan` support, and writable space in
`/tmp`. The default live invocation uses curl to fetch the public archive.
A local archive takes the same digest and version checks. An unavailable
archive, digest mismatch, missing prerequisite or failed assertion exits
nonzero with a short failure message.

```sh
scripts/check-probes --live
scripts/check-probes --live --archive /tmp/t3-0.1.18-linux-x64.tar.gz
```

## What the live probe exercises

1. Verify the archive before extraction and check `t3 --version`. Run
   `t3 serve --no-browser --host 127.0.0.1` with temporary `HOME` and
   `T3CODE_HOME`. Read the server's chosen port from its runtime record,
   verify its PID and origin, and wait for `GET /.well-known/t3/environment`.
2. Register a synthetic repository with `t3 project add PATH`. Use
   `t3 thread list --project PATH --json` to resolve that project and read
   its empty thread list through the running server.
3. Stop the server with SIGTERM and wait for clean exit. Move the state,
   repository and linked worktree aside and copy them back to their
   original paths. Restart, match the descriptor and on-disk
   `userdata/environment-id` against the original identity, and list
   threads by the same path again. Check both worktrees' Git registration,
   branches, index bytes, unstaged edits and untracked files.
4. Start a server with a fresh `T3CODE_HOME`. Confirm a new environment ID
   and require the same project-path query to exit 1 with the
   project-not-found error.

The fixture uses unborn Git branches and synthetic files. The probe
discards stock server output and prints only fixed results. Stock
processes receive a restricted environment with telemetry disabled and
Git as the only tool on their initial PATH. Node's HTTP(S) proxy points to
a reserved, non-listening loopback port and bypasses the proxy for T3's
loopback address. The test scope is local startup and stopped-state
restore. Provider runs, user pairing, existing thread history, remote
access, live backups and Boat lifecycle are outside this baseline.
