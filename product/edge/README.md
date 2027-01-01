# T3 Code on Boat

An unofficial, single-owner gateway for stock T3 Code 0.1.18. Use one Worker, one SQLite-backed Durable Object namespace, and one dedicated personal Boat sandbox per installation. Bookmark the public HTTPS origin.

## Configuration

For automatic mode, leave `BOAT_TRIAL_UNTIL` absent. Set these Wrangler variables and attach the Worker to the same custom domain as `PUBLIC_ORIGIN`. The shipped config disables Workers Dev and preview URLs.

| Variable | Value |
| --- | --- |
| `PUBLIC_ORIGIN` | Stable HTTPS origin, for example `https://t3.example.com`. Use the default HTTPS port and omit the trailing slash. |
| `BOAT_MACHINE_ID` | Exact sandbox `id` from Boat. |
| `BOAT_MACHINE_SIZE` | Exact sandbox `type`, either `small` or `default`. |
| `BOAT_ORIGIN` | Private `https://<subdomain>-8787.on.boat.dev`, using that sandbox's exact Boat subdomain. |
| `ENVIRONMENT_ID` | Exact T3 environment ID returned by the host runtime. |

Configure `BOAT_API_KEY` for the personal Boat account, `BOAT_PORT_AUTH` as the raw value of its private `_port_auth` cookie, and `RUNTIME_TOKEN` to match the runtime. Set separate `OWNER_KEY`, `OPERATOR_KEY`, `SESSION_KEY` and `RUNTIME_TOKEN` secrets. Each uses 32 random bytes encoded as 43 unpadded base64url characters. Supply the owner key to the browser owner and keep the operator key for the private controls. Rotating either the owner or session key invalidates signed gateway cookies. Disable edge caching for the custom domain.

The Durable Object stores the installation identity, pause, revoked gateway sessions, resume intent, lease state and any operator wake plan. Keep its namespace and binding on redeploy. A change to the pinned origins, machine ID, size or environment ID requires a deliberate new installation with a fresh namespace. A configuration mismatch blocks traffic on the old namespace.

### Fixed bookmark trial

Use a fresh disposable Worker, origin and SQLite namespace for a short test of login, native pairing and the stock UI on an already running private host. The owner must independently verify the machine, private port, runtime and Boat `archiveAfter` before issuing the trial.

- Set `PUBLIC_ORIGIN` to exactly `https://<worker>.<account>.workers.dev` and configure the runtime for that same origin. Keep the normal machine, size, Boat origin and environment pins and the `BOAT_PORT_AUTH`, `RUNTIME_TOKEN`, `OWNER_KEY`, `OPERATOR_KEY` and `SESSION_KEY` secrets.
- **Omit the `BOAT_API_KEY` binding entirely.** Set the plain string variable `BOAT_TRIAL_UNTIL` to one canonical UTC instant in `YYYY-MM-DDTHH:mm:ss.sssZ` format. Choose a future instant no later than either the verified `archiveAfter` or 30 minutes from issuance. The Worker rejects deadlines over 30 minutes ahead of its clock. It has no access to the issuance time or Boat lease.
- The Worker rejects both bindings together, even with an empty API key. It also rejects configurations missing both. The exact deadline is part of the trial installation identity and gateway session signature. Changing it or switching modes on an initialized namespace fails closed.

Use the normal sign-in and pairing flow below. Each authorized app request and WebSocket upgrade must pass authenticated runtime readiness. The trial never contacts the Boat control API, schedules alarms, starts the machine or extends its lease. The lease page and TTL headers describe the fixed access deadline. The host can go offline earlier.

Operator status returns `mode: "trial"`, `paused`, `expiresAt` in Unix milliseconds, `ttlSeconds` and `phase` (`active`, `paused` or `expired`). Active means the access window is open. It makes no claim about host readiness. Operator pause is permanent and safe to repeat. Unpause, wake reads and writes, hold and release return 409 with valid credentials. Status, pause, lease and logout remain available after expiry.

Pause and logout block new admissions and are checked on WebSocket traffic in either direction. At cutoff the gateway rejects authenticated app requests with 503, aborts pending runtime fetches, ends open HTTP streams and closes both sides of each socket, including idle connections. It cannot undo work already received by T3 or revoke a native T3 session.

### Host contract

Run the Linux x64 stock release `t3-0.1.18-linux-x64.tar.gz` from `pingdotgg/t3code` at `54edf6af83e72fefa86c2977afdd762b9075101c`. Its SHA-256 is `f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`.

The dedicated `t3-boat-app.service` serves stock T3 at `127.0.0.1:3773`. Run it as `t3-app` with `HOME=/srv/t3-boat/data`, `T3CODE_HOME=/srv/t3-boat/data/.t3` and repositories in `/srv/t3-boat/data/projects`. The data root belongs to `t3-app`. The `t3-boat-runtime.service` accepts private Boat port 8787 traffic, validates the runtime token and any supplied Origin, removes private credentials, rewrites Host and supplied Origin for `PUBLIC_ORIGIN`, and proxies to the loopback T3 server. Preserve or set `X-Forwarded-Proto: https` on that final hop so stock T3 sees the public scheme for secure cookies, OAuth and DPoP.

The Worker replaces any client `_port_auth` with its configured value, adds `X-T3-Boat-Runtime` and `X-Forwarded-Proto: https`, and rewrites a supplied same-origin browser Origin to `BOAT_ORIGIN`. It leaves an absent Origin absent. Only the Worker calls the runtime's authenticated `GET /_t3/ready`. Readiness requires HTTP 200 with JSON `{"ok":true,"environmentId":"<pinned-id>","version":"0.1.18"}`. The runtime uses 503 without raw upstream errors when unavailable. The Worker reserves the full `/_t3/` prefix and never serves the upstream readiness endpoint publicly.

## Browser access and native pairing

1. Open the public bookmark, or open a T3 browser pairing link on that origin. Sign in with the gateway owner key if prompted. The gateway returns to the path and query you opened. Its form JavaScript preserves the fragment across the login redirect so a native pairing token in the fragment stays in the browser.
2. Wait for T3 Code to load. In automatic mode, the gateway keeps the original URL during startup and offers retry. An already signed-in browser coming from an external site may need to click **Retry** before the visit can start the machine.
3. For a new browser profile, use T3's own pairing. While the machine is up, run this with the installed v0.1.18 `t3` CLI as `t3-app` on the host.

   ```sh
   env HOME=/srv/t3-boat/data T3CODE_HOME=/srv/t3-boat/data/.t3 \
     t3 auth pairing create --ttl 10m --label "Owner browser" --base-url https://t3.example.com
   ```

   Substitute the exact public origin. Open the printed `/pair#token=…` link in the same browser profile or paste the one-time token into T3's pairing form. If the link expires during startup or was already consumed, mint a new link. Each browser profile needs its own native session. Desktop clients and standalone remote tools do not share the browser's gateway cookie and are outside this integration.

Ordinary app requests keep T3's cookies, bearer auth, DPoP, paths and queries. WebSockets carry native authentication, subprotocol, text and binary messages. Same-install redirects are rewritten to the bookmark. Redirects to other origins fail closed, so any T3 feature that requires an HTTP redirect off-origin may need a separate flow. The gateway session has its own 12-hour host-only, Secure, HTTP-only cookie and does not create, refresh or revoke a T3 session.

## Controls

The table describes automatic mode. See [Fixed bookmark trial](#fixed-bookmark-trial) for trial restrictions and expiry behavior.

| Interface | Authentication and behavior |
| --- | --- |
| `GET /_t3/status` | Public. Returns `{"ok":true}` for the gateway itself. No Boat request. |
| `GET /_t3/login`, `POST /_t3/login` | Login form. POST accepts URL-encoded `key` and optional local `next` with the public Origin. No Boat request. |
| `POST /_t3/logout` | Same-origin form. Revokes the signed gateway cookie and clears it in the browser. |
| `GET /_t3/lease` | Owner session. Shows the last observed lease and buttons for a hold, release and logout. No Boat reading or wake. |
| `POST /_t3/hold`, `POST /_t3/release` | Owner session and public Origin. Request up to 30 minutes of eligibility to renew an observed ready lease, or remove that hold. These controls do not start a machine. |
| `GET /_t3/operator/status` | `Authorization: Bearer <OPERATOR_KEY>`. Returns the stored pause, lease and last resume observation. No Boat request. |
| `POST /_t3/operator/pause`, `POST /_t3/operator/unpause` | Same operator bearer. Pause blocks new admissions and lifecycle writes, clears hold and activity windows, and disarms a pending wake. Unpause restores admission without rearming the wake. |
| `GET /_t3/operator/wake` | Same operator bearer. Returns the wake plan, its last observed result and the current alarm readback. No Boat request. |
| `PUT /_t3/operator/wake`, `DELETE /_t3/operator/wake` | Same operator bearer and quoted current revision in `If-Match`. PUT takes one exact future UTC instant in `text/plain` and creates or replaces the plan. DELETE has an empty body and cancels it. |

Pause and logout affect new admissions. Requests already admitted can finish. Accepted WebSocket connections are checked on later client activity, at most once per 30 seconds. An idle connection can outlive pause or logout until it sends traffic or disconnects. Use T3's native access controls to revoke T3 sessions.

## One-shot operator wake

The wake is off until the operator explicitly sets a plan. Create the job independently in stock T3, then choose a future wake time before that job with time for Boat to resume and T3 to become ready. Use `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ`. Replace or cancel the wake yourself when the T3 job changes. The gateway has no access to the job schedule.

Use your bookmark in place of the example host, a future UTC instant in place of the sample, and your operator key already available to your shell.

```sh
wake=https://t3.example.com/_t3/operator/wake
curl -sS -H "Authorization: Bearer ${OPERATOR_KEY}" "$wake"

# Create when the returned revision is 0.
curl -sS -X PUT -H "Authorization: Bearer ${OPERATOR_KEY}" -H 'If-Match: "0"' \
  -H 'Content-Type: text/plain' --data-binary '2030-01-02T03:04:05.000Z' "$wake"

# Replace when the returned revision is 1.
curl -sS -X PUT -H "Authorization: Bearer ${OPERATOR_KEY}" -H 'If-Match: "1"' \
  -H 'Content-Type: text/plain' --data-binary '2030-01-02T03:08:05.000Z' "$wake"

# Cancel when the returned revision is 2.
curl -sS -X DELETE -H "Authorization: Bearer ${OPERATOR_KEY}" -H 'If-Match: "2"' "$wake"
```

After a lost mutation reply, repeat the same request with the original `If-Match`. If it is still the latest change, the response reports the current state of that revision. An exact retry can restore a missing alarm while the wake time is still in the future. A stale revision returns `412` with the current plan. A missing or invalid precondition returns `428`. Pause disarms the plan and invalidates its revision. Cancellation, replacement and pause can fence a pending resume up until the Boat request has been sent.

`wakeAt` preserves the scheduled instant. The alarm readback `alarm.at` is in Unix milliseconds. `confirmed` means the stored alarm matched the current plan. `waiting-for-renewal` means the shared alarm is set for an earlier lease check and that check must arm the wake. `missing` or `unconfirmed` indicates a plan without a confirmed wake alarm. The gateway will not start the machine before the chosen instant or send a scheduled resume more than 60 seconds late. A missing or late alarm can leave the wake `missed`. There is no separate fallback timer.

Only the first eligible delivery can request a resume. It uses the same ownership, capacity and durable intent as a browser visit. The wake reports the last observed `phase` and `observedAt` in Unix milliseconds. `ready` means Boat reported an unexpired lease and the pinned T3 runtime passed readiness. If startup or the resume reply is uncertain, the alarm can make read-only wake checks for up to three minutes from the chosen instant. `unconfirmed` means observation ended without readiness. Check the existing operator status for the resume receipt and lease. Readiness is an observation of the host and makes no assertion about whether the independent T3 job ran.

**A scheduled resume requests a 15-minute Boat TTL.** The wake itself creates no browser session or renewal eligibility. Leave enough time for startup and the job, including potential Boat archival at expiry while the job is still running. A machine that is already running keeps its current lease unless existing activity or a hold authorizes renewal. Stock T3 owns its jobs. The gateway never starts or replays a job and never stops or provisions the machine. Verification uses local synthetic services and workerd.

## Resume and lease behavior

The current Boat CLI defaults Keep Going mode to `wallet`. Disabling Keep Going alone can leave that mode in place. For included-only use, explicitly select `fail` for extra starts and verify `"keepGoing": {"enabled": false, "mode": "fail"}` in `boat --org personal --no-update limits --all --json`. Like the operator, the Worker also accepts an absent or null mode with `enabled: false`. Any other mode, including `wallet` or `invoice`, blocks browser resumes, scheduled resumes and lease extensions. The Worker never changes billing settings.

- An authenticated, eligible browser document visit may resume a confirmed archived snapshot or a completed personal stop with a snapshot. Both require a valid `stoppedAt` after the Unix epoch and no later than the current time, checked again at dispatch. The Worker checks machine identity, size, personal ownership and state, then reads `GET /api/v1/limits` at `https://boat.dev`. A resume needs an explicit zero-dollar next start, a free active slot, at least three remaining starts in each window, at least 1,200 seconds of included time and more than 1,200 seconds before the plan period ends. Contradictory or unrecognized responses veto writes.
- The Worker records an intent before `POST /api/v1/sandboxes/<id>/resume` with `{"ttlSeconds":900}`. Concurrent visits join the same check. A 200, 202 or lost reply still requires a live Boat readback and matching runtime readiness. The Worker never reissues a resume for the same stopped timestamp, including after a restart. If a resume stays unconfirmed, check it in Boat. If it did not take effect, recover the machine there and visit the public bookmark when it is back. A successful readiness observation lets the gateway handle a later, independently stopped generation.
- If an older release recorded an invalid stop timestamp, status and pause return `resume: null`. The stored receipt still blocks automatic resumes and extensions, even after restart or unpause. A stopped machine reports `resume-unconfirmed` on the next check. Pause and investigate the prior operation before manual recovery. A valid pending or uncertain receipt remains visible.
- During automatic startup, eligible browser visits keep retrying GETs within the same seven-minute window when private readiness returns 502, 503 or 504. App API calls and socket handshakes return 503 with `Retry-After: 5` when unavailable. A failed or delayed app POST is never queued or replayed by the gateway. If a request reached T3 before its reply was lost, check its outcome in T3 before resubmitting.
- A ready document visit opens at most one hour of automatic renewal eligibility per visit. Authenticated application HTTP traffic and client WebSocket messages can keep the last ten minutes of activity current within that window. Explicit holds cover quiet work. Inside the last five minutes of a lease, the gateway checks live included capacity with the same 1,200-second margin and may send `PATCH /api/v1/sandboxes/<id>` with `{"ttlSeconds":900,"extendOnly":true}`. Readback verifies the extension. An uncertain extension is not repeated against the same observed expiry. The shared alarm preserves the earlier of the next renewal check and the wake plan.
- The gateway never provisions or calls stop. No atomic T3 consent hook has been proven. **Boat can archive at TTL expiry while T3 work is still running.** The lease page shows the last observed TTL and proxied HTTP responses carry `X-T3-Boat-TTL-Seconds` plus `X-T3-Boat-Lease-Warning` inside the last five minutes. Stock T3 does not display those headers. Capacity checks and Boat writes are separate API calls. Keep the dedicated sandbox and account settings stable across a gateway operation.

## Verification

With Node.js 22 or newer, run `npm ci --ignore-scripts` and `npm test`. The test dependencies run Cloudflare's local Workers runtime with a real SQLite Durable Object and synthetic upstreams. The Worker itself uses native ES modules and has no production npm dependencies. Tests cover a local WebSocket round trip and do not need a Boat or Cloudflare account.
