# Optional bucket files

Use this Linux mount for ordinary files you want to open from T3. It uses an
existing dedicated private S3-compatible bucket. The host works without it.
Keep keys, configs, T3 state, Git repositories and worktrees, databases, provider
state, and recovery archives on local or other purpose-built storage. T3's
home, state, and projects stay under `/srv/t3-boat/data`. Use the bucket mount by
its explicit path, `/srv/t3-boat-files/mount`.

The optional mount is for reading files through T3. The app service uses
`ProtectSystem=strict` with `ReadWritePaths=/srv/t3-boat/data`, leaving the
mount path read-only in the service's filesystem view. The isolated writer
checks below run as `t3-app` from a host shell in the host mount namespace.

## Set up on the dedicated host

Use trusted Linux builds of rclone 1.70.3 and FUSE 3 with systemd. The unit
expects `/usr/bin/rclone` and `/usr/bin/fusermount3`. Run the following as the host
operator in the host PID and mount namespaces. Use this only where `t3-app` is a
dedicated, non-root account and mount handles are kept within that account.
Keep other writers, including remote clients, off the bucket during maintenance.

The cache needs an existing dedicated local ext4 filesystem mounted directly at
`/var/cache/t3-boat-files`, with 10–12 GiB recommended and no other uses or bind
mounts. Its capacity provides the hard ceiling. Rclone trims toward 8 GiB,
keeps 1 GiB free when possible, and expires unused cache entries after six hours.
Open or dirty files can exceed the rclone size target. The guard checks both the
reported cache state and the filesystem's available space and inodes. Keep this
filesystem persistent across restarts. Skip the opt-in if suitable local storage
is unavailable.

For initial setup, verify the cache mount with
`findmnt -rn -M /var/cache/t3-boat-files -t ext4`. Verify
`findmnt -rn -M /srv/t3-boat-files/mount` reports no mount before preparing the
underlying directory. Enable `user_allow_other` in the host's `/etc/fuse.conf`
for the unprivileged mount daemon. The kernel applies the mounted file modes.

```sh
getent passwd t3-files >/dev/null || sudo useradd --system --user-group --no-create-home \
  --home-dir /var/cache/t3-boat-files --shell /usr/sbin/nologin t3-files
sudo chown t3-files:t3-files /var/cache/t3-boat-files
sudo chmod 0700 /var/cache/t3-boat-files
sudo install -d -m 0710 -o root -g t3-files /etc/t3-boat-files /srv/t3-boat-files
sudo install -d -m 0700 -o t3-files -g t3-files \
  /etc/t3-boat-files/private /srv/t3-boat-files/mount
sudo install -D -m 0755 -o root -g root \
  deploy/files/t3-boat-files-check /usr/local/libexec/t3-boat-files-check
sudo install -m 0644 -o root -g root deploy/files/t3-boat-files.service /etc/systemd/system/
```

Use the mount daemon's dedicated primary group only for that daemon. Keep
`t3-app` out of the group. The root-owned parent starts at mode `0710` with no
access ACL. The empty underlying mount directory is `0700` and belongs to
`t3-files`. Even with the parent open, an unmounted directory denies reads and
writes to `t3-app`. On the FUSE mount, directories are `0700` and files are
`0600`, owned by `t3-app`. The control socket is inside the mount daemon's
private runtime directory. Keep root access and the service account restricted.

Use `sudoedit /etc/t3-boat-files/mount.env` to create the following two lines in
order. Use the existing bucket's name, limited here to lowercase alphanumerics
and hyphens, and the number from `id -u t3-app`. Make this file
`root:root` mode `0600`.

```text
BUCKET=existing-private-files-bucket
APP_UID=1234
```

As `t3-files`, configure a remote named `files` of type `s3` with your provider's
HTTPS endpoint and bucket-scoped credentials. Use the provider's private bucket
access settings and give the credentials only the required bucket list and
object read/write/delete permissions. Set `no_check_bucket = true` so rclone
skips bucket creation, keep object HEAD requests enabled, and keep historical
object views disabled. Store the config at
`/etc/t3-boat-files/private/rclone.conf` with mode `0600`. Use the same config and
cache on remount. Enter credentials in the trusted interactive configurator.

```sh
sudo -u t3-files /bin/sh -c 'umask 077; exec /usr/bin/rclone config --config /etc/t3-boat-files/private/rclone.conf'
```

Reserve the key `t3-boat-health.txt` at the bucket root. Prepare it through the
same remote with the six bytes produced by `printf 'ready\n'`. The guard asks
the S3 backend for fresh object metadata, which works even when the FUSE cache
already has a directory listing. Keep a separate copy of the marker's content
if you need to restore it.

```sh
sudo systemctl daemon-reload
```

## Start or remount

Keep the parent closed and the app and relay stopped. Exit all remaining
`t3-app` shells and jobs. Start the files service manually and run the guard.

```sh
sudo systemctl start t3-boat-files.service &&
sudo /usr/local/libexec/t3-boat-files-check guard
```

The files service records the mount generation at startup. If registration
fails, leave the parent closed while the daemon drains. A different mount
under a running service requires investigation and a controlled startup.

### Resume T3

To make the mount available, require a clean guard and open the parent with
`sudo chmod 0711 /srv/t3-boat-files`. To resume with the mount offline, leave
the parent closed after a successful unmount and preflight.

Start the relay. Systemd starts `t3-boat-app.service` and runs the authenticated
workspace startup check in `t3-boat-check.service` before the relay starts.

```sh
sudo systemctl start t3-boat-runtime.service &&
sudo systemctl is-active --quiet t3-boat-app.service &&
sudo systemctl is-active --quiet t3-boat-runtime.service &&
sudo systemctl show -p Result -p ExecMainStatus t3-boat-check.service
```

Require the chain to succeed and the check to show `Result=success` and
`ExecMainStatus=0`. On the operator machine, run `op ready` from the
[private port setup](operations.md#2-install-bootstrap-and-publish-the-private-port)
to confirm the authenticated relay reports the pinned T3 identity and version.
Resume use only after these checks pass. If any check fails, close the parent,
stop the relay and app, and follow [startup and recovery](../product/runtime/README.md#startup-and-recovery)
before retrying from the appropriate mount check.

## Drain and unmount before maintenance

1. Stop submitting work, let T3 tasks finish and close file handles. Close the
   parent with `sudo chmod 0710 /srv/t3-boat-files`. Stop
   both services with `sudo systemctl stop t3-boat-runtime.service t3-boat-app.service`
   and exit any remaining shells or jobs using `t3-app`.
   Closing the parent denies new path lookups. Stopping existing processes
   releases descriptors and working directories they may already hold. Keep
   the parent closed, leave the app stopped, and serialize any root actions on
   the mount until unmount finishes. If the app unit is failed, inspect the
   failure, confirm its processes are gone and clear the failed state with
   `sudo systemctl reset-failed t3-boat-app.service` before rerunning the guard.
2. Leave rclone running while it uploads. Run
   `sudo /usr/local/libexec/t3-boat-files-check guard`. Exit 0 means the checks
   passed for a manual unmount. Any other exit, missing result, or timeout
   means wait or investigate. Keep rclone and the cache intact. Retry the
   guard after uploads finish, errors are resolved, or connectivity returns.
3. While the parent remains closed, run
   `sudo -u t3-files /usr/bin/fusermount3 -u /srv/t3-boat-files/mount`.
   Require a successful normal unmount. If it reports busy or fails, keep the
   daemon and cache intact and investigate holders before repeating the guard.
   After it succeeds, run `sudo systemctl stop t3-boat-files.service` and
   `sudo /usr/local/libexec/t3-boat-files-check preflight` to confirm that the
   protected empty directory is exposed again. Keep the parent closed and
   follow [Start or remount](#start-or-remount) to restore mount access or
   [Resume T3](#resume-t3) to run with the mount offline.

The guard checks the systemd invocation, recorded FUSE and cache identities,
the Unix socket's rclone peer, the configured VFS, the access gate, the stopped
app service, the absence of `t3-app` processes, cache headroom, both cache trees,
and the bucket probe.
It requires explicit clean metadata for every cached file and checks counters
and mount identity again before succeeding. It conservatively vetoes every
remaining `t3-app` process, including idle processes and readers. A large
cache scan or slow backend can exhaust the 2.5-second check budget and veto.
The output is a point-in-time status for an operator. It never authorizes
auto-stop, sleep, or a reboot. There is no atomic consent hook.

## Recover after failure

Keep the parent closed and the app and relay stopped. Check
`systemctl status t3-boat-files.service` and
`journalctl -u t3-boat-files.service` locally for the failure. For an offline
bucket or stalled upload, restore the original bucket access and let the
running service retry. For cache pressure, keep all dirty data and metadata.
Resolve the storage pressure on the local filesystem before retrying. Never
delete individual cache entries, reuse a cache for another bucket, edit dirty
flags, or use lazy or forced unmount as a drain.

After a crash with a stopped daemon, preserve a local snapshot or copy of both
`vfs` and `vfsMeta` together before attempting recovery. Store it off the bucket
and protect it as user data. If a stale FUSE mount remains, verify its source
and ownership and clear it by normal unmount after all holders are gone.
Restart the service with the original config, bucket and persistent cache so
rclone can reload outstanding writes. Review missing or malformed metadata
against the preserved copy and bucket objects. If uncertain, keep access closed
and recover the affected files explicitly under new keys first. Confirm
important uploaded contents through an independent backend read before
releasing the snapshot. Run the guard and follow [Resume T3](#resume-t3)
before resuming access.

## Opt-in acceptance

- Start with a disposable test file and a dedicated private test bucket already
  under your control. With the files service, app and relay stopped and the
  parent temporarily open, verify from the host as `t3-app` that listing the
  mount directory and creating a file there both fail. Close the parent again
  before startup.
- Start the files service and run the guard with the app and relay stopped.
  Open the parent for the host test. Create, read and rename the file as
  `t3-app` from the host shell. Verify the renamed file and its contents through
  an independent `rclone cat` of the bucket object. Exit the host test processes,
  close the parent and rerun the guard. Follow [Resume T3](#resume-t3), then
  open the file for reading by its explicit mount path in T3.
- Quiesce T3 and stop the app and relay. With the parent temporarily open for
  this test, open that file read/write in a separate host `t3-app` process.
  Close the parent while the descriptor remains open. Run the guard and expect
  a veto even after upload counts reach zero. Close the descriptor and exit
  the host test process.
- With a disposable host write still queued, close the parent and exit the
  writer. Expect a guard veto. After upload, confirm the contents remotely and
  expect a clean check. With access closed, also test a missing disposable
  health marker and expect a veto. Restore it and recheck.
- Complete the normal unmount above. Verify that absent-mount reads and writes
  fail from the host as `t3-app` even with the parent temporarily open. Close
  it, remount with the same cache, and run the guard against the new generation.
  Follow [Resume T3](#resume-t3) and read the uploaded file through T3.

`scripts/test-files` exercises the checker offline with synthetic Linux mount
state, private RC responses, cache files, and process inputs. The opt-in checks
above cover real FUSE and provider behavior on the intended host.
