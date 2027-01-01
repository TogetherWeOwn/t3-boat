# Saved-thread recovery trial

`scripts/check-recovery` exercises the stock T3 Code v0.1.18 Linux x64 CLI and
the Rust CLI from [`product/vault`](../product/vault/README.md). It is opt-in
and runs outside the fast CI checks. The stock helper verifies the official
release archive SHA-256 before extraction and checks the binary version.
The archive digest is `f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`.
The upstream source reference is revision `54edf6af83e72fefa86c2977afdd762b9075101c`.

## Run on a disposable Linux x86_64 runner

Use Bash, curl, Python 3.12+, Node 22+, Git with `worktree add --orphan`, and
stable Rust 1.87+ with Cargo and a native linker for the locked Vault build.
The [complete product suite](compatibility.md#run-the-checks) uses current
stable Rust and also builds the runtime (Rust 1.88+). The runner needs a local
filesystem that supports the vault's Linux file operations. Put the official archive
outside the checkout and fetch Cargo's locked dependencies before entering the
network namespace. These are the only setup steps that need network access.

```bash
scratch=$(mktemp -d /tmp/t3-recovery-input.XXXXXXXX)
archive="$scratch/t3-0.1.18-linux-x64.tar.gz"
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --output "$archive" \
  https://github.com/pingdotgg/t3code/releases/download/v0.1.18/t3-0.1.18-linux-x64.tar.gz
cargo fetch --locked --manifest-path product/vault/Cargo.toml
```

Run the following from the checkout on a runner with `unshare`, `ip`, `setpriv`
and `sudo`. The namespace contains only loopback. `setpriv` drops back to the
calling user's UID and GID before executing the trial. If your runner already
provides an isolated namespace with loopback up, run `scripts/check-recovery
--live --archive "$archive"` directly inside it as an unprivileged user.

```bash
sudo unshare --net -- sh -c '
  ip link set lo up &&
  exec setpriv --reuid "$SUDO_UID" --regid "$SUDO_GID" --init-groups --no-new-privs "$@"
' sh env "HOME=$HOME" "PATH=$PATH" "$PWD/scripts/check-recovery" --live --archive "$archive"
```

For a custom toolchain cache, pass `CARGO_HOME` and `RUSTUP_HOME` through the
example's `env` command. The vault builds with `cargo build --locked --offline`
in `/tmp`. The trial uses a private temporary data root as `HOME`, with `.t3`
and both Git checkouts underneath it. It keeps runtime output, local session
tokens, the ephemeral vault key, and signed asset URLs out of stdout and stderr.
Temporary trial data, build products, and the exported archives are removed at
exit. The input archive is caller-owned.

## What passing proves

1. Stock `project add` registers the synthetic repo. The authenticated loopback
   application RPC saves a real thread with no initial message, then persists a
   synthetic PNG through the attachment API. `thread list --project` and
   `thread show` resolve the project and thread, including the linked worktree.
   The signed asset route serves the original PNG bytes. The thread has zero
   runs and messages.
2. After clean stock shutdown and descendant process exit, the vault generates a
   temporary identity and captures generation 1. An identical snapshot retry
   returns the same receipt. The trial copies the ciphertext into a separate
   temporary directory and runs `verify` there against the receipt's SHA-256.
   A restore into the occupied path fails and leaves the original bytes intact.
3. Stock reads back a title change made after the accepted checkpoint. The
   trial also writes a later worktree file. After shutdown it moves the original
   root aside. A bad digest and a different destination each fail without
   installing data. A restore from the export to the original absolute path
   matches the saved tree by file digest, names, and symlink targets before T3
   restarts. The same environment and thread IDs reopen with the checkpoint's
   title and attachment bytes. The later title and file are lost. Both Git
   checkouts retain their linked registration and exact staged, unstaged, and
   untracked bytes. The linked worktree retains its ignored draft.
4. A new title is saved, captured as generation 2 using the first accepted
   digest as its parent, exported, verified, and restored. Stock reopens the
   same thread with the new title. A fresh data root on the same runner has a
   different environment ID, rejects the saved project path, and returns no
   title for the saved thread ID through `orchestration.getThreadTitles`.

The trial covers a graceful, quiesced checkpoint on one machine. The export
has a separate path on the same runner. The PNG is a stored attachment fixture
served by T3, with no sent message. Booting a replacement machine, exporting to
independent storage, browser pairing, provider sessions, and preserving writes
after the accepted checkpoint are outside the trial.
