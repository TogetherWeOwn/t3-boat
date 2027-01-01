# Private browser and recovery fixture

Use only on a **fresh, disposable Linux test host** with an empty
`/srv/t3-boat/data/projects`. Leave stock T3 0.1.18 running as `t3-app` on
`127.0.0.1:3773` with the shipped managed policy in place. The fixture uses
`project add --log-level error` so policy notices stay out of the parsed result.

Run from the root of a trusted checkout accessible to `t3-app`. That user must
be able to run Python 3.10+, Git supporting `worktree add --orphan` and Node
22+ (`node` with built-in `WebSocket`) on the PATH used by `sudo`. Both modes
check Node before opening a session or writing fixture data. Keep the receipt
private and outside the data root.

```bash
receipt="$(sudo -u t3-app mktemp -d /var/tmp/boat-trial.XXXXXXXX)/receipt.json"
run_fixture() {
  sudo -u t3-app env HOME=/srv/t3-boat/data T3CODE_HOME=/srv/t3-boat/data/.t3 \
    "$PWD/probes/recovery/fixture.py" "$1" --disposable --receipt "$receipt" \
    --t3 /opt/t3-boat/t3-0.1.18/t3
}
sudo cat /etc/t3-boat/environment-id | run_fixture seed
```

Seed compares the installed pin from stdin with the live descriptor and local
state. It creates `$HOME/projects/boat-acceptance/` with a dirty Git project,
a dirty linked worktree and a synced marker. In your paired browser open
**Boat acceptance → Boat acceptance notebook**. Leave it empty. The PNG is
stored through the attachment API without sending a message or starting a run.

Keep an independent copy of the mode-0600 receipt (IDs and SHA-256 only).
After reboot or restore at the same absolute paths, set `receipt` to that
private file owned by `t3-app`, redefine the function above if needed, and run
`run_fixture verify`. It checks the original environment, project and thread,
title, zero runs and messages, Git registration and bytes, marker and signed
attachment bytes. Both modes revoke their local session on exit (two-minute
expiry). For isolated testing only, add `--port NUMBER` for another loopback
stock port.

Expect `PASS` and exit 0. Seed publishes the receipt only after successful
readback and session revocation. Repeating seed exits 1 with
`FAIL receipt or projects directory occupied`, even with a new receipt path.
If a failed seed left partial data, discard that test installation before
reseeding. This fixture does not perform a backup, restore or browser sign-in.
