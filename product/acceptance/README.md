# P12 acceptance verifier

Run with Python 3.8+ from the repository root. Supply the candidate's full Git SHA and exact T3 Code package version from the release pin.

```sh
python3 -B product/acceptance/verify.py full "$CANDIDATE_SHA" "$T3_VERSION" "$PRIVATE_BUNDLE"
scripts/test-acceptance
```

| Scope | Required observations |
| --- | --- |
| `full` | At least five complete paired trials. Each covers browser, power veto, revocation, key rotation, direct Android, unattended scheduling and independent recovery. Every trial must meet every bound. |
| `browser` | At least one browser trial covering anonymous denial, two concurrent owner visits, correct thread, streaming reconnect and paired browser timings. |
| `recovery` | At least one independent recovery trial with the direct baseline, archive rejection, write-loss check and post-recovery write. |

The CLI returns 0 with `RECEIPTS_MATCH <scope>`, or 1 with a fixed `FAIL <reason>`. The narrow scopes check their own timing bounds and confer only their stated scope. The output contains no measured values, input identifiers, paths or URLs. To exercise synthetic receipts, place `--synthetic` before the scope. That mode requires `kind: "synthetic"` and emits `SYNTHETIC_PASS <scope>`. The public test runner generates synthetic input in temporary directories and invokes the CLI as a subprocess.

## Collect operator evidence

Use an operator-controlled disposable sandbox and seeded data. Keep the bundle, logs, fixture manifests, credentials and provider receipts outside the repository and public CI. Use independent provider, controller, client and restore observations. For example, take Boat period IDs and opening times from Boat's own history, resume attempt and acceptance counts from the controller's durable journal, and usable-thread times and received frames from the clients. Preserve the captures privately and include the SHA-256 of each original capture or consolidated capture file under `captures`. Capture digests must be distinct across sources and trials. Normalize only the fields below. Enter actual observations even when they fail. Include every trial in the measured run.

Record wall-clock times in UTC Unix milliseconds. Synchronize observers and record clock accuracy privately. Use a single harness clock for both ends of each elapsed client measurement where possible, and verify any cross-clock ordering before recording a run. Equal timestamps cannot establish strict ordering. All observations belong within the trial window, except historical provider period starts. Trial windows must be ordered and disjoint. Checkpoints pair separate provider and controller readings for the same stable cut. Wait for the provider history and controller journal to settle before taking each cut. Preserve the ordered period history from the same starting point for all cuts on a machine, including across trials. Use the same bookmark, workspace, thread and seeded thread-content digest across trials. Collect candidate build details from the running deployment and independently check the expected artifact against the release manifest. Use equivalent machine capacity, client location and app-readiness criteria for direct and proxied controls.

### Browser

1. Confirm the source machine is stopped. Time the authorized direct baseline from issuing the wake to seeing the seeded thread in a usable T3 client. Capture exactly one added Boat period and zero controller dispatches. Let the machine stop normally and take a new checkpoint.
2. Open the bookmark anonymously. Record the denial and take another checkpoint while the machine is still stopped. Then start two owner visits with distinct sessions before either is usable. Confirm the same seeded thread through each visit, including the content digest. Compare the next cut to the anonymous cut. It must show one added Boat period, one dispatch attempt and one confirmed dispatch. A ready VM alone does not count as a usable app.
3. On the running machine, time a direct read and a proxied read to the same usable-thread criterion. Proxied warm latency may exceed direct by 500 ms. Cold latency runs from the first proxied request until both clients are usable and may exceed the direct cold baseline by 10 s, up to 420 s total.
4. In the first owner session, record one tagged event in a live stream, break the transport, then reconnect and record the next tagged event. Compare their order, sequence and content to an independent T3 event capture. Record every occurrence of the tagged events, including duplicates. Take a final provider/controller cut and check that streaming required no extra resume.

### Full controls and schedule

1. Observe ongoing work and its identity, send a supported sleep request, record the veto and observe the same active work afterward. Revoke the first browser session and retry it, then use a fresh owner session to read the thread. Check the old scoped key before rotation. Verify the new key in use, confirm the old key is retired in the issuer inventory, then observe the old key denied and the new key still working. Use inventory identifiers rather than key material.
2. Use the supported Android client on the actual device to connect over the direct route. Confirm the expected thread and fixture content at the destination and corroborate the route in the ingress record. Record `failed` or `unverified` if any of this is missing. These outcomes fail the full check.
3. Arm a native one-time job carrying a unique, harmless marker. Record the persisted wake alarm and the native due time from their own sources. Close application clients, confirm a completed unforced stop, then capture the stopped cut. Observe real alarm delivery and exercise redelivery of that same alarm identity before the effect. Do not send an application request to check for the effect. Use complete ingress observations across client routes and an independent durable effect journal to establish the first application request after closing clients and the complete marker record. Read back the marker on that first reconnect and capture the final provider/controller cut after known retries have settled. The effect must persist exactly once, from its due time through 30 s later, and strictly before that first request. The stopped-to-running cut must add exactly one provider period and one attempted and accepted wake.

### Recovery

1. Measure the direct baseline from start through usable thread and a verified disposable write. Seed a tracked staged change, a distinct unstaged change, an untracked file, a separate linked worktree with its own tracked state, and an attachment that can be read through the restored app. Capture the expected fixture independently at the chosen backup boundary. For example, hash binary Git diffs with external diffs and text conversion disabled, hash sorted manifests of untracked files and linked worktree paths, modes and bytes, and hash the attachment payload and its reference. Use the same canonicalization on both sides. Include the persisted scheduled marker in full trials, or a separately seeded persisted marker in recovery-only trials.
2. Enumerate the verified, independently readable generations from the private vault inventory in increasing order and verify at least two during the trial, including the latest. Record the last acknowledged protected write in the expected dataset. Then acknowledge a distinct write after the latest verification without exporting it. Fence the original writer, confirm the fence with a separate observation, and start with a clean replacement. Preserve the original.
3. Try a deliberately wrong disposable artifact. Record its actual digest, explicit rejection and whether it published anything. Recover the latest verified generation from the independent store on the clean replacement. Check the restored installation, the same bookmark and thread, and the recovered dataset using fresh reads on the replacement. Probe specifically for the later write and record whether it exists. Make a different write and independently read it back. The measured restore path runs from starting the correct restore through this readback. Its overhead over the direct baseline may be up to 120 s. Earlier diagnosis and the wrong-artifact exercise have their own timestamps.

## Receipt format, schema 1

Use one UTF-8 JSON object at most 4 MiB. All listed keys are required and extra keys or duplicate keys fail. Hashes and opaque identity labels use 64 lowercase hexadecimal digits. Use SHA-256 for content and capture digests and stable private pseudonyms for identities. Git SHA uses 40 lowercase hex digits. Counts are nonnegative integers. Times are integer UTC milliseconds no later than the verifier clock. Lists preserve observed order.

- Bundle fields are `schema` (1), `kind` (`operator` for private captures), `scope`, `candidate` (Build) and `trials` (Trial list).
- Build has `git_sha`, `t3_version` (exact package version such as `1.2.3`) and `artifact` (candidate artifact digest).
- Trial has `start`, `end`, `build`, `view`, `bookmark` and `captures`. The View has `machine`, `workspace`, `thread` and `thread_digest` (the seeded content). Capture keys are `provider controller client` for browser, `provider source vault replacement` for recovery, and `provider controller client source vault replacement` for full.
- Include exactly the section keys for the scope. They are `browser` or `recovery` for the narrow scopes and `browser controls schedule recovery` for full.

| Reused object | Fields |
| --- | --- |
| Observation | `start end route outcome view`. Routes are `direct`, `proxy` or `android_direct` as specified below. Successful reads use `verified`. |
| Visit | Observation with `session bookmark` added. |
| Checkpoint | `at machine state periods requested accepted`. State is `stopped` or `running`. Periods are ordered `{id, started}` objects. Counters are cumulative. |
| Action | `at identity outcome`. |
| Dataset | `staged unstaged untracked worktree attachments marker last_write`. All values are independently computed digests. |

**Browser.** `direct_before direct_after before after_anonymous after_visits after_stream` are Checkpoints. `cold_direct warm_direct` are direct Observations, and `visits` (two in request-start order) and `warm_proxy` are proxied Visits. `anonymous` has `at outcome` with expected outcome `denied`. `stream` has `server received session thread first dropped reconnected last`. The two independent event lists each contain ordered `{seq, digest}` entries.

**Controls.** Supply the three Action lists and one Android Observation. The Action identities follow these sequences.

| Key | Identities in order | Outcomes in order |
| --- | --- | --- |
| `power` | Work, same work, same work | `busy vetoed busy` |
| `revoke` | First browser session three times, fresh session | `verified revoked denied verified` |
| `rotate` | Old key, new key, old key twice, new key | `verified verified retired denied verified` |
| `android` | Observation with `route: "android_direct"` | `verified` |

**Schedule.** Supply `armed alarm_due due normal_stop before alarm deliveries marker marker_digest effects first_client_at reconnect marker_readback after`. `armed`, `alarm_due`, `due` and `first_client_at` are times. `normal_stop` is an Action for the source machine with `completed` reserved for confirmed unforced stops. `before` and `after` are Checkpoints. `alarm` and `marker` are identities. `deliveries` contains `{at, id}` for each observed delivery. `effects` contains `{at, id, digest}` for each persisted occurrence. `reconnect` is a proxied Visit. `marker_readback` is the separately read digest.

**Recovery.** Supply `baseline catalog expected later_write fence replacement clean_at wrong restored next_write`. `baseline` is a direct Observation. `catalog` is a list of `{number, digest, verified_at}`. `expected` is a Dataset. `later_write` is `{at, digest}` for the acknowledged unprotected write. `fence` is an Action with the source machine identity and observed outcome `fenced`. `replacement` is the new machine identity. `clean_at` is when clean destinations were confirmed on that machine. `wrong` is `{start, end, digest, outcome, published}` with expected `rejected` and a JSON boolean for publication. `restored` is `{number, digest, started, ready, view, data, later_write_present, bookmark, build}`, with Dataset `data`, a boolean for presence, and View and Build from the restored installation. `number` and `digest` identify the generation actually opened. `ready` is the verified read at the restored bookmark. `next_write` is `{ack_at, read_at, written, read_back}` with two independently observed digests.

The verifier checks consistency of the supplied observations and timing bounds offline. The operator or reviewer must establish provenance by examining the private captures, their digests, completeness, clocks and the deployed build. The program cannot authenticate a capture, detect a coordinated fabrication, or bound write loss after the last verified backup. No live acceptance was performed in this checkout.
