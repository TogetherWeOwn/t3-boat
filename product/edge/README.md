# T3 Code on Boat

An unofficial, single-owner gateway for stock T3 Code 0.1.18. Use one Worker, one SQLite-backed Durable Object namespace, and one dedicated personal Boat sandbox per installation. Bookmark the public HTTPS origin.

## Configuration

Set these Wrangler variables and attach the Worker to the same custom domain as `PUBLIC_ORIGIN`. The shipped config disables Workers Dev and preview URLs.

| Variable | Value |
| --- | --- |
| `PUBLIC_ORIGIN` | Stable HTTPS origin, for example `https://t3.example.com`. Use the default HTTPS port and omit the trailing slash. |
| `BOAT_MACHINE_ID` | Exact sandbox `id` from Boat. |
| `BOAT_MACHINE_SIZE` | Exact sandbox `type`, either `small` or `default`. |
| `BOAT_ORIGIN` | Private `https://<subdomain>-8787.on.boat.dev`, using that sandbox's exact Boat subdomain. |
| `ENVIRONMENT_ID` | Exact T3 environment ID returned by the host runtime. |

Configure `BOAT_API_KEY` for the personal Boat account, `BOAT_PORT_AUTH` as the raw value of its private `_port_auth` cookie, and `RUNTIME_TOKEN` to match the runtime. Set separate `OWNER_KEY`, `OPERATOR_KEY`, `SESSION_KEY` and `RUNTIME_TOKEN` secrets. Each uses 32 random bytes encoded as 43 unpadded base64url characters. Supply the owner key to the browser owner and keep the operator key for the private controls. Rotating either the owner or session key invalidates signed gateway cookies. Disable edge caching for the custom domain.

The Durable Object stores the installation identity, pause, revoked gateway sessions, resume intent and lease state. Keep its namespace and binding on redeploy. A change to the pinned origins, machine ID, size or environment ID requires a deliberate new installation with a fresh namespace. A configuration mismatch blocks traffic on the old namespace.

### Host contract

Run the Linux x64 stock release `t3-0.1.18-linux-x64.tar.gz` from `pingdotgg/t3code` at `54edf6af83e72fefa86c2977afdd762b9075101c`. Its SHA-256 is `f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2`.

The dedicated `t3-boat-app.service` serves stock T3 at `127.0.0.1:3773`. Run it as `t3-app` with `HOME=/srv/t3-boat/data`, `T3CODE_HOME=/srv/t3-boat/data/.t3` and repositories in `/srv/t3-boat/data/projects`. The data root belongs to `t3-app`. The `t3-boat-runtime.service` accepts private Boat port 8787 traffic, validates the runtime token and any supplied Origin, removes private credentials, rewrites Host and supplied Origin for `PUBLIC_ORIGIN`, and proxies to the loopback T3 server. Preserve or set `X-Forwarded-Proto: https` on that final hop so stock T3 sees the public scheme for secure cookies, OAuth and DPoP.

The Worker replaces any client `_port_auth` with its configured value, adds `X-T3-Boat-Runtime` and `X-Forwarded-Proto: https`, and rewrites a supplied same-origin browser Origin to `BOAT_ORIGIN`. It leaves an absent Origin absent. Only the Worker calls the runtime's authenticated `GET /_t3/ready`. Readiness requires HTTP 200 with JSON `{"ok":true,"environmentId":"<pinned-id>","version":"0.1.18"}`. The runtime uses 503 without raw upstream errors when unavailable. The Worker reserves the full `/_t3/` prefix and never serves the upstream readiness endpoint publicly.

## Browser access and native pairing

1. Open the public bookmark, or open a T3 browser pairing link on that origin. Sign in with the gateway owner key if prompted. The gateway returns to the path and query you opened. Its form JavaScript preserves the fragment across the login redirect so a native pairing token in the fragment stays in the browser.
2. Wait for T3 Code to load. While it starts, the gateway keeps the original URL and offers retry. An already signed-in browser coming from an external site may need to click **Retry** before the visit can start the machine.
3. For a new browser profile, use T3's own pairing. While the machine is up, run this with the installed v0.1.18 `t3` CLI as `t3-app` on the host.

   ```sh
   env HOME=/srv/t3-boat/data T3CODE_HOME=/srv/t3-boat/data/.t3 \
     t3 auth pairing create --ttl 10m --label "Owner browser" --base-url https://t3.example.com
   ```

   Substitute the exact public origin. Open the printed `/pair#token=…` link in the same browser profile or paste the one-time token into T3's pairing form. If the link expires during startup or was already consumed, mint a new link. Each browser profile needs its own native session. Desktop clients and standalone remote tools do not share the browser's gateway cookie and are outside this integration.

Ordinary app requests keep T3's cookies, bearer auth, DPoP, paths and queries. WebSockets carry native authentication, subprotocol, text and binary messages. Same-install redirects are rewritten to the bookmark. Redirects to other origins fail closed, so any T3 feature that requires an HTTP redirect off-origin may need a separate flow. The gateway session has its own 12-hour host-only, Secure, HTTP-only cookie and does not create, refresh or revoke a T3 session.

## Controls

| Interface | Authentication and behavior |
| --- | --- |
| `GET /_t3/status` | Public. Returns `{"ok":true}` for the gateway itself. No Boat request. |
| `GET /_t3/login`, `POST /_t3/login` | Login form. POST accepts URL-encoded `key` and optional local `next` with the public Origin. No Boat request. |
| `POST /_t3/logout` | Same-origin form. Revokes the signed gateway cookie and clears it in the browser. |
| `GET /_t3/lease` | Owner session. Shows the last observed lease and buttons for a hold, release and logout. No Boat reading or wake. |
| `POST /_t3/hold`, `POST /_t3/release` | Owner session and public Origin. Request up to 30 minutes of eligibility to renew an observed ready lease, or remove that hold. These controls do not start a machine. |
| `GET /_t3/operator/status` | `Authorization: Bearer <OPERATOR_KEY>`. Returns the stored pause, lease and last resume observation. No Boat request. |
| `POST /_t3/operator/pause`, `POST /_t3/operator/unpause` | Same operator bearer. Pause blocks new admissions and lifecycle writes and clears hold and activity windows. Unpause restores admission without making a Boat request. |

Pause and logout affect new admissions. Requests already admitted can finish. Accepted WebSocket connections are checked on later client activity, at most once per 30 seconds. An idle connection can outlive pause or logout until it sends traffic or disconnects. Use T3's native access controls to revoke T3 sessions.

## Resume and lease behavior

- An authenticated, eligible browser document visit may resume a confirmed archived snapshot or a completed personal stop with a snapshot. The Worker checks machine identity, size, personal ownership and state, then reads `GET /api/v1/limits` at `https://boat.dev`. A resume needs an explicit zero-dollar next start, Keep Going disabled, a free active slot, at least three remaining starts in each window and at least 1,200 seconds of included time and plan period margin. Contradictory or unrecognized responses veto writes.
- The Worker records an intent before `POST /api/v1/sandboxes/<id>/resume` with `{"ttlSeconds":900}`. Concurrent visits join the same check. A 200, 202 or lost reply still requires a live Boat readback and matching runtime readiness. The Worker never reissues a resume for the same stopped timestamp, including after a restart. If a resume stays unconfirmed, check it in Boat. If it did not take effect, recover the machine there and visit the public bookmark when it is back. A successful readiness observation lets the gateway handle a later, independently stopped generation.
- The waiting page makes fresh GETs while startup is pending. App API calls and socket handshakes return 503 with `Retry-After: 5` when unavailable. A failed or delayed app POST is never queued or replayed by the gateway. If a request reached T3 before its reply was lost, check its outcome in T3 before resubmitting.
- A ready document visit opens at most one hour of automatic renewal eligibility per visit. Authenticated application HTTP traffic and client WebSocket messages can keep the last ten minutes of activity current within that window. Explicit holds cover quiet work. An alarm can renew a ready lease but never wakes a machine. Inside the last five minutes of a lease, the gateway checks live included capacity with the same 1,200-second margin and may send `PATCH /api/v1/sandboxes/<id>` with `{"ttlSeconds":900,"extendOnly":true}`. Readback verifies the extension. An uncertain extension is not repeated against the same observed expiry.
- The gateway never provisions or calls stop. No atomic T3 consent hook has been proven. **Boat can archive at TTL expiry while T3 work is still running.** The lease page shows the last observed TTL and proxied HTTP responses carry `X-T3-Boat-TTL-Seconds` plus `X-T3-Boat-Lease-Warning` inside the last five minutes. Stock T3 does not display those headers. Capacity checks and Boat writes are separate API calls. Keep the dedicated sandbox and account settings stable across a gateway operation.

## Verification

With Node.js 22 or newer, run `npm ci --ignore-scripts` and `npm test`. The test dependencies run Cloudflare's local Workers runtime with a real SQLite Durable Object and synthetic upstreams. The Worker itself uses native ES modules and has no production npm dependencies. Tests cover a local WebSocket round trip and do not need a Boat or Cloudflare account.
