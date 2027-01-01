# Unattended stock scheduling trial

On Linux x86_64, stock T3 Code v0.1.18 ran one overdue gate after a clean
restart, before the first client request. A second restart produced no extra
line. The paused control produced none. Both tasks had zero runs and the
project had zero threads.

This is a local scheduler check. The fixture starts the server itself. It
doesn't wake Boat, use the gateway's one-shot wake, synchronize deadlines,
test a provider turn or establish full acceptance. It gives no exactly-once
guarantee across a crash between the file write and task update. The
[keep-running decision](power-contract.md) still applies.

## Run

Use Bash, Python 3.12+, Node 22+ with WebSocket, Git and an unprivileged user.
Run `scripts/check-schedule --live [--archive PATH]` in a disposable network
namespace with only loopback up. The check is offline. Without `--archive`
it looks for `t3-0.1.18-linux-x64.tar.gz` in the current directory.

From the checkout on a disposable Linux runner with curl, sudo, unshare, ip
and setpriv, download the public input first. The namespace setup below
brings up its own loopback and drops privileges before running the probe.

```bash
scratch=$(mktemp -d /tmp/t3-schedule-input.XXXXXXXX)
archive="$scratch/t3-0.1.18-linux-x64.tar.gz"
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 180 \
  -o "$archive" https://github.com/pingdotgg/t3code/releases/download/v0.1.18/t3-0.1.18-linux-x64.tar.gz
sudo unshare --net -- sh -ec '
  ip link set lo up
  exec setpriv --reuid "$SUDO_UID" --regid "$SUDO_GID" --init-groups --no-new-privs "$@"
' sh env "PATH=$PATH" "$PWD/scripts/check-schedule" --live --archive "$archive"
```

The [stock verifier](../probes/stock/stock.py) checks SHA-256
`f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`
on a private copy before extraction, then checks the CLI version. Each run
uses fresh state under `/tmp`, a synthetic home and a restricted tool path.
The input archive remains yours. The probe revokes short-lived local sessions,
stops stock, checks for descendants and removes its private directory.

## Evidence

- Stock `project add` registers an empty directory. `scheduledTasks.upsert`
  saves two enabled `once` tasks due together about 15 seconds later.
  `scheduledTasks.setEnabled` pauses one and clears its deadline. Stock
  requires prompt and model fields, so both contain inert placeholders.
  The [gate](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L1625-L1637)
  appends its generated task ID to the project's `effects` file and exits 1
  to skip dispatch. No command or prompt can be passed to the check.
- Clients close and stock exits cleanly before the deadline. The file must
  still be absent one second past due. Each restart allows 45 seconds for
  the new PID's runtime record and marker. Only local files and process
  status are checked before reconnect. Exact bytes must match one active
  ID plus newline, including after 11 seconds (two five-second tick periods)
  and after each shutdown.
- The first HTTP request checks stock identity. `scheduledTasks.subscribe`
  must return the same tasks with only the active deadline cleared and its
  update time advanced. The next restart must preserve that entire result.
  `thread list` must stay empty. CLI and RPC calls have 15-second limits,
  as does graceful shutdown. A forced stop fails the check.

Expect `PASS` receipts and exit 0. Missing opt-in, a non-isolated network,
a bad digest, a missed deadline during setup, an absent or duplicate effect
or a task mismatch fails the trial with exit 1. Rerunning starts from scratch.
