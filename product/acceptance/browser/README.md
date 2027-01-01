# Opt-in browser smoke test

Run only on a disposable, isolated Linux client against an approved private installation. Use Node 22+ and a sandboxed headless Chromium with a normally trusted certificate for the bookmark. Set `CHROMIUM` to the installed browser executable if needed. No npm install. The client talks only to the bookmark. **Owner visits can cause the gateway to resume or renew the machine.** Arrange the machine state and check provider history independently.

Use one private directory (0700) outside the checkout, with caller-owned regular JSON files (0600, no links). Use neutral filenames. Supply only the listed fields.

| File | JSON fields |
| --- | --- |
| `pair.json` | `origin` (exact HTTPS bookmark origin, no slash or port), `environmentId`, `title` (unique recent saved thread visible in the sidebar), `ownerKey`, `links` (array of two fresh stock `/pair#token=…` absolute URLs on that origin) |
| `visit.json` | The same `origin`, `environmentId` and `title` |
| `anon.json` | Only `origin` |

1. With stock 0.1.18 awake, [mint two links](../../edge/README.md#browser-access-and-native-pairing). Run `scripts/check-live-browser pair "$dir/pair.json"`. Both browsers sign in and pair independently. Discard the pairing input afterward.
2. With the machine stopped, run `scripts/check-live-browser anonymous "$dir/anon.json"`. Expect an API 401 and the gateway login form. Verify separately that no start occurred.
3. On the same client, run `scripts/check-live-browser reconnect "$dir/visit.json"` before either session expires (gateway lifetime 12 hours). The browsers start together and allow seven minutes for gateway retries. After both visits verify, the client cuts the first browser's connections and requires fresh RPC on a new socket without reloading.

Exit 0 means the checks passed. Exit 1 reports the failure stage. The JSON line gives UTC start and end times per visit and the transport drop and recovery times when observed. A verified visit checks the pinned descriptor, authenticated session, matching thread ID and title in the live shell snapshot and visible sidebar row. This smoke test cannot establish thread contents, event continuity, provider behavior or full acceptance.

**Protect `profiles.json` like a password.** It contains the two pairs of session cookies in plaintext, a binding digest and the thread ID. Reconnect reuses them in fresh temporary browser directories. Pair refuses existing or pending state. If interrupted or a link was consumed, check and revoke any orphan sessions, use a fresh directory and mint two new links. Destroy disposable client storage after the drill.

Offline regression checks run with `node --test product/acceptance/browser/browser.test.mjs`.
