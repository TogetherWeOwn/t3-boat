# T3 Boat vault

`t3-boat-vault` snapshots one quiesced Linux data root to immutable, encrypted
generation files. A T3 Boat host uses `/srv/t3-boat/data` as `HOME`,
`/srv/t3-boat/data/.t3` as `T3CODE_HOME`, and `/srv/t3-boat/data/projects` for
repositories. The full tree includes T3 identity, database files and their WAL
and shared-memory files, attachments, Git metadata and linked worktrees, and
ignored and untracked drafts.

Build Vault alone with stable Rust 1.87+, Cargo and a native linker on Linux.
Use local filesystems that support `openat2` (Linux 5.6 or later), atomic
no-replace rename, and file and directory `fsync`. The checks below also use
rustfmt, Clippy, Git, Python 3 with SQLite support and `sqlite3` on PATH.
The [complete product suite](../../docs/compatibility.md#run-the-checks)
uses current stable Rust (runtime build minimum 1.88) and Python 3.12+.

```sh
export CARGO_TARGET_DIR="$(mktemp -d /tmp/t3-boat-vault-build.XXXXXXXX)"
cargo build --release --locked --manifest-path product/vault/Cargo.toml
vault_cli="$CARGO_TARGET_DIR/release/t3-boat-vault"
```

## Capture and accept a generation

Provide absolute paths. Prepare a vault directory independent of the T3 data
disk and a separate key directory. Both must be owned by the CLI user with
mode `0700`. Keep their ancestors stable and use paths free of bind-mount
aliases. The CLI user needs read access to the whole source and needs write
access to the parent of the stable data path at restore time. Restore also
requires permission to set the captured numeric owners and groups. Preserve
the numeric `t3-app` identity on the replacement.

```sh
data=/srv/t3-boat/data
# Set vault_dir and key to the prepared absolute paths.
"$vault_cli" keygen --data-root "$data" --vault-dir "$vault_dir" --key "$key"
```

Key generation creates one age identity with mode `0600` and uses no stdout.
An existing key path blocks key generation. Keep a recoverable copy of the
identity independently of the data disk and archive store. The identity file
and the archive directory both belong outside the data root, and the identity
belongs outside the archive directory.

Before capture, fence all writers, drain in-flight writes, and hold the fence
through the command. This includes T3, coding agents, Git operations, and any
other process that writes under the root. Use `--quiesced` only after confirming
the fence. It is an assertion by the operator. The vault has no facility to
fence writers or to authorize stopping a machine. Unknown writer or acceptance
states veto automatic stop.

```sh
"$vault_cli" snapshot --data-root "$data" --vault-dir "$vault_dir" --key "$key" \
  --quiesced --generation 1

"$vault_cli" snapshot --data-root "$data" --vault-dir "$vault_dir" --key "$key" \
  --quiesced --generation "$next_generation" --parent-sha256 "$accepted_sha256"
```

Generation numbers start at 1. For generation N > 1, the vault requires
`N-1.tar.age` in the same directory and verifies it against the supplied
parent pin. The first generation takes no parent pin. On success, the CLI
prints one JSON line with `generation` (integer), `parentSha256` (lowercase
hex or null), `sha256` (lowercase hex digest of the ciphertext), and `bytes`
(ciphertext length). Each file is named `<generation>.tar.age` with mode
`0400`, and the CLI verifies its entire staged readback before publishing
it. A retry of the same captured tree and parent returns the original
receipt after verification. A differing retry for the same generation fails.
Concurrent publication uses a single atomic no-replace rename.

The operator owns the accepted generation and digest record. Keep it
independent of the archive directory and serialize updates to it. Verify the
durable copy against the receipt before advancing the accepted pin. The vault
enforces uniqueness within one vault directory. Use one acceptance record to
enforce uniqueness across independent copies or machines. Expect diagnostics
on stderr and a nonzero exit on failure. A failure emits no successful
receipt. If a capture exits after publication but before the receipt, retry
the identical quiesced capture and parent pin.

## Verify and restore

Set `generation` and `sha256` from the independent acceptance record. Copy
the ciphertext to a caller-owned vault directory with its original filename
and mode `0400`. Recover the identity separately. Set `environment_id` from
the independent runtime pin for this installation.

```sh
"$vault_cli" verify --data-root "$data" --vault-dir "$vault_dir" --key "$key" \
  --generation "$generation" --sha256 "$sha256" --expect-environment "$environment_id"

"$vault_cli" restore --data-root "$data" --vault-dir "$vault_dir" --key "$key" \
  --generation "$generation" --sha256 "$sha256" --expect-environment "$environment_id"
```

With `--expect-environment`, the archived `.t3/userdata/environment-id` must be
a regular file containing the pinned UUID with at most one final newline.
Missing or mismatched identities block verification and installation. The
operator always requests this check. Omit the option only for generic archive
checks that do not establish which T3 environment would be restored.

Both commands authenticate and fully read the pinned generation and emit the
same receipt. Restore requires the original absolute path and an absent
destination. Fence the original writer, keep the replacement offline, and
move any old tree aside before restoring. The CLI stages the tree privately
beside its destination, syncs it, and installs it atomically. Keep startup
fenced until restore exits successfully. If the result is lost and the
destination exists, move the destination aside and retry from the accepted
pin. The exact data path preserves Git worktree pointers, absolute internal
symlinks, and other path references.

## Format and limits

- Each archive is a full GNU tar tree and a small encrypted header, using
  age 0.13 hybrid post-quantum identities and authenticated streaming
  encryption. A pinned generation restores on its own. Its parent digest
  records lineage, and the CLI checks the immediate parent during capture.
  Keep older artifacts and pins for recovery points.
- Capture streams directly to encrypted staging. Verify streams without
  extracting. Restore needs space for a full plaintext staging tree. Temp
  files and directories use `.key-*`, `.snapshot-*`, and `.restore-*`
  prefixes. A forced interruption can leave staging behind. Remove abandoned
  staging only after confirming no command is using it. Each capture costs
  another full archive. Set `--max-bytes` on snapshot, verify, or restore to
  limit ciphertext bytes per artifact read or written.
- The format keeps file bytes, directory structure, numeric owners, modes,
  internal hard links, symlink text, and modification times at whole-second
  precision. It maps pre-epoch modification times to the epoch. It rejects
  special files, nested mounts, set-ID regular files, external hard links,
  and symlinks with external or unsafe traversal. Relative link targets may
  use leading `..` within the root. Extended attributes, ACLs, sparse layout,
  and external Git object stores or mounts are outside the format.
- The CLI preserves SQLite files byte-for-byte, including committed WAL data
  from the fenced root. Application-level SQLite and Git integrity are
  exercised by the synthetic restore drill. Production validity depends on
  quiescence and the source files. Recovery includes writes captured by the
  pinned generation.

```sh
cargo fmt --check --manifest-path product/vault/Cargo.toml
cargo test --locked --manifest-path product/vault/Cargo.toml
cargo clippy --locked --all-targets --manifest-path product/vault/Cargo.toml -- -D warnings
```
