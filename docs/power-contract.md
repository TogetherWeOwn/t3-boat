# T3 Code power and device admission

**P07 decision. Keep the dedicated machine running.** Stock T3 Code v0.1.18
has no supported atomic consent API for unattended stop. Treat positive active
work as a veto and an idle, stale, unavailable, or incomplete observation as
insufficient consent. Apply the same veto to a quiet process group or successful
readiness check. The owner can still wake the machine through the authenticated
bookmark after an operator-managed stop.

The source review is pinned to
`54edf6af83e72fefa86c2977afdd762b9075101c`. GitHub release metadata gives the
same commit and the supplied SHA-256
`f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`
for `t3-0.1.18-linux-x64.tar.gz`. The archive and stock server were outside
the execution scope of these probes. The reference experience authenticates
before waking and lets the application own consent and its next deadline.
[T3 release metadata](https://api.github.com/repos/pingdotgg/t3code/releases/tags/v0.1.18)
· [omb-boat 0ad8fc0 handoff, lines 25–28](https://github.com/TogetherWeOwn/omb-boat/blob/0ad8fc0bf418e62d76682ad51a3026537179dbe5/docs/t3-handoff.md#L25-L28)

## What stock T3 exposes

- `KeepAwake.hasActiveWork` reads projections for preparing, starting, or
  running runs, selected pending background work, and pull request watches
  with pending checks. Its run predicate excludes queued and waiting.
  `activeWork` takes an event cursor before the initial read and rechecks on
  selected events. This improves observation, and work can still be accepted
  immediately after any read. The Linux consumer uses a logind sleep inhibitor
  with a 60-second release grace. That delay gives back-to-back work time to
  start and carries no consent for a Boat stop.
  [Predicate and event stream, lines 161–276](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/background/KeepAwake.ts#L161-L276)
  · [Grace, lines 25–26](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/background/KeepAwake.ts#L25-L26)
  · [Linux inhibitor, lines 83–99](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/background/KeepAwake.ts#L83-L99)
  · [Setting and consumer, lines 292–305](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/background/KeepAwake.ts#L292-L305)
  · [Inhibitor wiring, lines 352–362](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/background/KeepAwake.ts#L352-L362)
- The stock route assembly supplies HTTP and RPC services. The workflow and
  scheduled-task RPCs expose state and ordinary mutations. The shutdown
  finalizer interrupts a worker, prepares optional provider restart
  continuations, shuts down provider sessions and reconciles. It runs once
  shutdown has begun, so an operator cannot use it to obtain a pre-stop
  admission fence or an authoritative wake deadline.
  [Route assembly, lines 1036–1066](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/server.ts#L1036-L1066)
  · [RPC handlers, lines 4008–4071](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/ws.ts#L4008-L4071)
  · [Shutdown finalizer, lines 559–594](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/serverRuntimeStartup.ts#L559-L594)
  · [Restart continuations, lines 1395–1455](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L1395-L1455)
- The in-process scheduler starts after activation and ticks every five
  seconds. Changes invalidate its due hint. The timed poll considers enabled,
  non-running rows, and re-reads the task before dispatching. Upserts can
  change `nextRunAt`. Pausing writes a null deadline. The list and the
  projected activity predicate cannot fence independently admitted webhooks,
  terminals, queued jobs, workflows, or provider writes.
  [Scheduler, lines 30–59](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduling/Scheduler.ts#L30-L59)
  · [Due hint, lines 639–648](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L639-L648)
  · [Timed poll, lines 2040–2085](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L2040-L2085)
  · [Dispatch checks, lines 1515–1551](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L1515-L1551)
  · [Edits and pauses, lines 2478–2482 and 2525–2541](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L2478-L2541)
- Fixed-time occurrences are still eligible at exactly ten minutes late.
  Beyond that, the older slot is missed. A later slot within grace can run.
  A late interval processes its due slot and advances on the original
  cadence to the next future slot, skipping intervening slots. A persisted
  overdue one-time slot can run. Saving a new enabled one-time schedule at or
  before the present is rejected. Recurring timed runs with unfinished prior
  work can skip a new dispatch, sometimes steering the existing queued copy.
  Timed gates can skip dispatch on nonzero exit and record an error on timeout.
  A stale skip update is conditional on the original row identity and state.
  [Schedule calculation, lines 16–41](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/Schedule.ts#L16-L41)
  · [60-second interval minimum, lines 24–29](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/contracts/src/scheduledTask.ts#L24-L29)
  · [Grace, lines 121–130](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/Schedule.ts#L121-L130)
  · [Current slot, lines 228–243](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/Schedule.ts#L228-L243)
  · [Poll dispatch, lines 2064–2082](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L2064-L2082)
  · [One-time validation, lines 415–446](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L415-L446)
  · [Gate result, lines 1493–1498](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L1493-L1498)
  · [Skip and edit recheck, lines 1553–1644](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L1553-L1644)
  · [Conditional advancement, lines 1929–1967](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/scheduledTasks/ScheduledTaskService.ts#L1929-L1967)

## Minimum hook for unattended stop

1. A supported app operation closes admission for every source of work under
   the same authority that owns jobs, workflows, terminals and timers. It must
   cover existing HTTP and WebSocket sessions, scheduled and webhook dispatch,
   any deferred writes and child processes. Drain and persist accepted work
   through a durable checkpoint, or veto on busy, queued, waiting for approval,
   dirty, unknown, or otherwise unresolved state. Refuse if ownership of all
   relevant writers cannot be established.
2. With admission still fenced, return consent bound to the exact environment,
   app instance, generation and expiry. Include the authoritative earliest
   deadline, or an explicit absence. Confirm that generation's external wake
   alarm or cancellation before committing. Recheck the deadline with enough
   time for shutdown, resume, readiness and scheduler dispatch. A visit,
   deadline change, lost confirmation, or expired consent must abort or
   invalidate the operation while it can still be cancelled.
3. Keep the fence through commit. Make commit, abort and reconciliation
   idempotent by operation identity. Reconcile a lost stop receipt against
   independent state before retrying. Reopen admission on confirmed abort.
   A visit after a committed stop can request one coordinated wake. A future
   live drill must prove both the last acknowledged write survives a normal
   stop and an unattended scheduled effect lands once before a visitor
   reconnects.

The missing guarantee is application-owned admission plus durable quiescence
under one stop decision. An external gate sees only its own traffic. A Linux
process-group stop pauses that group at an arbitrary point, with possible
pending writes and work outside the group. Even wider process containment
would still need an app checkpoint and authoritative deadline. Keep the
default veto until a supported hook provides those guarantees.

## Android cold bootstrap

**The first stock request cannot identify the paired phone.** An enabled saved
connection starts from the mobile catalog. The Android driver uses saved route
ordering. With multiple eligible routes, it can check descriptors before it
chooses one. With a single direct route it can go straight to authorization,
which also verifies the descriptor before sending credentials. A fresh
reconnect therefore starts with an unauthenticated
`GET /.well-known/t3/environment`, or reuses the result of that probe. An
anonymous client can send the same request. The stock handler only returns
the descriptor.
[Mobile startup, lines 82–99 and 128–150](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/mobile/src/startup.ts#L82-L150)
· [Android route ordering, lines 57–68](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/mobile/src/connection/runtime.ts#L57-L68)
· [Single and multi-route paths, lines 172–185](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/connection/driver.ts#L172-L185)
· [Route check, lines 373–405](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/connection/driver.ts#L373-L405)
· [Descriptor client, lines 12–25](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/environment/descriptor.ts#L12-L25)
· [Descriptor handler, lines 727–738](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/http.ts#L727-L738)

A feasible shape would serve a schema-valid cache of public metadata for the
exact public bookmark and environment without waking. A cold cache miss
would fail closed. Keep identity, release version, compatibility and needed
capabilities consistent with stock. The stock schema requires a label and
platform in addition to the environment ID, version and capabilities. A
descriptor may carry host metadata, so cache only fields the owner intends
to publish. The runtime's readiness body contains only readiness fields.
[Descriptor schema, lines 293–309](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/contracts/src/environment.ts#L293-L309)
· [Stock descriptor fields, lines 396–413](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/environment/ServerEnvironment.ts#L396-L413)
· [omb-boat discovery behavior, lines 64–74](https://github.com/TogetherWeOwn/omb-boat/blob/0ad8fc0bf418e62d76682ad51a3026537179dbe5/product/edge/README.md#L64-L74)

**The next request is a conditional opportunity.** Saved direct credentials
can be bearer or DPoP. Stock mobile's normal path requests
`POST /api/auth/websocket-ticket/rpc` and can fall back to the bare ticket
path after a `404`. A DPoP credential can first try
`POST /oauth/token` when near or past expiry. Keep that renewal request
out of cold admission in this proposal. Once awake, stock T3 issues the
ticket and verifies subsequent requests. The experiment also keeps generic
session checks, health probes, pairing requests and runtime control out
of cold admission.
[Saved credentials, lines 138–171](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/connection/resolver.ts#L138-L171)
· [Endpoint verification before bearer use, lines 239–312](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/authorization/service.ts#L239-L312)
· [Direct WebSocket headers opt-in, lines 241–249](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/connection/layer.ts#L241-L249)
· [DPoP renewal and ticket order, lines 626–670 and 687–725](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/authorization/service.ts#L626-L725)
· [Ticket requests and fallback, lines 237–298 and 327–398](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/client-runtime/src/authorization/remote.ts#L237-L398)
· [Stock ticket and token routes, lines 548–584](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/contracts/src/environmentHttp.ts#L548-L584)

The integration has no scoped authority that can verify those credentials
and current revocations while T3 is asleep. Stock validates the session
signature with a private server key and consults a persisted session record
for expiry and revocation. DPoP adds proof verification against the bound key
and request. A Worker would need a narrowly scoped admission record enrolled
through trusted verification while awake, plus timely renewal and revocation
that fails closed on uncertain freshness. For DPoP the verifier must also
validate request binding, proof freshness and replay. Keep the stock signing
key, app database, owner auth, Boat cookie and runtime token outside device
admission. With the shipped stock interfaces, use an authenticated owner
wake and connect or pair to the already-running origin. Never infer
recognition from a User-Agent, a presented session ID or token claims alone.
[Signing key, lines 562–570](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/auth/SessionStore.ts#L562-L570)
· [Signature, expiry and revocation checks, lines 872–936](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/auth/SessionStore.ts#L872-L936)
· [Request and DPoP checks, lines 939–987](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/apps/server/src/auth/EnvironmentAuth.ts#L939-L987)

Physical device proof remains open. Use a disposable stock Android install
and a disposable environment. Capture redacted method, path, status, credential
presence and the wake count from the controller and Boat. Verify direct
pairing and a usable saved reconnect at the same HTTPS bookmark from a
stopped machine. Show no wake for the descriptor, generic checks and
expired, unknown and revoked clients. Show a single wake for recognized
retries, then a real authenticated RPC or workspace read. Exercise both
ticket-first and renewal-first reconnects and measure whether cold readiness
fits the app's timeout and proof lifetime. Where a scoped verifier remains
unavailable, prove the explicit owner-wake path and keep automatic device
wake disabled.

## Integration boundary

The stable public bookmark is `PUBLIC_ORIGIN`. The Worker forwards to
`BOAT_ORIGIN=https://<subdomain>-8787.on.boat.dev` with the `_port_auth`
cookie and `X-T3-Boat-Runtime: <RUNTIME_TOKEN>` using a 43-character
unpadded base64url token. It strips edge authentication and rewrites a
supplied Origin to the Boat origin. The runtime validates its token and
Origin, strips private credentials, rewrites Host and any supplied Origin
to the public bookmark, and proxies to stock T3 on `127.0.0.1:3773`.
The runtime reserves `/_t3/*` for control. Only the authenticated Worker
can call `GET /_t3/ready`. Its response is
`200 {"ok":true,"environmentId":"...","version":"0.1.18"}` or `503`
without raw upstream errors.

`t3-boat-app.service` runs T3 as `t3-app` with
`HOME=/srv/t3-boat/data`, `T3CODE_HOME=/srv/t3-boat/data/.t3` and repos
under `/srv/t3-boat/data/projects`. `t3-boat-runtime.service` runs the
loopback proxy. These probes are standalone and use disposable fixtures.

## P02 receipts

Run `scripts/test-power` on Linux with Python 3.10+ and its standard library.
The runner discovers `probes/power/test_*.py` and
`probes/device/test_*.py`. The Linux fixture acknowledges work over a
pipe, then fsyncs each numbered file before publishing it by rename.
The parent confirms `SIGSTOP` with `waitid` and reads the files
independently. The child has a 20-second running limit, waits in the parent
are bounded at four seconds, and cleanup kills and reaps a stopped child.
Temporary files live under `/tmp`. The receipt is about concurrent process
writes and scope. It establishes no storage guarantee across power loss.

| Fixture | Observed result |
| --- | --- |
| Passive read, work admitted in the gap, then close and freeze | Idle observation, admission `202`, later admission `503`. Three managed receipts after gate closure and before freeze. Zero managed receipts and five independent receipts while frozen. Three more managed receipts after thaw. |
| Gate closed before admission | `503` and zero managed receipts. Retrying after thaw is accepted and produces a receipt. A forced fixture abort reaps its stopped child. |
| State and schedule | Busy, queued, waiting for approval, open terminal, unknown or missing inventories veto. Earlier, later, cancelled and imminent deadlines require current consent and alarm confirmation as applicable. UTC fixtures cover skip, a persisted one-time occurrence, interval cadence, and both sides of the fixed-time grace boundary. |
| Saved Android requests | Anonymous descriptor lookup and generic checks make zero wake calls. Unknown, expired and revoked fixture credentials each produce `401` and zero wakes. A valid synthetic verifier result on the ticket route invokes a wake callback. |

The guard and scheduler are synthetic models. Verification does not execute
T3, a Boat operation, an external alarm, the Android app, or a credential
verifier. The fixtures cover a fixed UTC daily slot and an interval with a
prevalidated period. They provide no evidence for local time zone or DST
changes, exact-once routine effects, or the real cold client retry sequence.
