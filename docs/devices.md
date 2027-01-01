# Browser sessions and devices

Use the personal HTTPS bookmark in a browser. The gateway owner key authorizes access and eligible document visits can wake the machine. Native T3 pairing gives that browser profile access to the workspace. Each new profile needs its own pairing. A short-lived pairing link can expire while the machine starts. Mint a fresh link once it is ready. Pair only at the bookmark origin. [Browser access and pairing](../product/edge/README.md#browser-access-and-native-pairing)

The gateway cookie lasts 12 hours. T3 controls the lifetime and revocation of its own sessions. Gateway logout revokes that gateway session for new admissions. An admitted request can finish. Accepted sockets are checked on later client activity, at most once per 30 seconds. An idle socket can stay open until it sends traffic or disconnects. Use T3's own controls to revoke native credentials. [Gateway controls](../product/edge/README.md#controls)

## Stock Android

Stock Android direct wake is unavailable. Its first reconnect can probe `/.well-known/t3/environment` without identifying the device. Saved bearer or DPoP credentials on later requests cannot establish gateway admission. The gateway requires a browser session even while the machine is running. Waking from the bookmark establishes host readiness only. A native direct connection requires a separately supported private route and its own pairing. The shipped bookmark provides no native direct route. Desktop and standalone clients also fall outside this integration. [Device admission and stock request sequence](power-contract.md#android-cold-bootstrap)

## Physical device check

Use a disposable stock Android installation on a physical device and a dedicated test environment. Keep the evidence private.

1. With the machine stopped, attempt direct discovery and a saved reconnect against the proposed route. Check the descriptor and ordinary probes, plus attempts with unknown, expired and revoked test credentials. Confirm zero wake requests and zero new Boat running periods before opening the browser. Record what the app actually displays and any timeout, along with redacted request method, path, status and credential presence.
2. Wake through the authenticated browser and confirm the pinned T3 environment is ready. If a supported private direct route exists, pair the Android app there and exercise a saved reconnect after closing and reopening the app. Read the expected thread and fixture content in the app and confirm the route in ingress records. Verify that invalid or revoked credentials fail. Keep the app build, time, route and resulting observations with the controller and Boat evidence.
3. Mark direct Android `failed` or `unverified` when the usable thread, fixture content or direct-route evidence is missing. Use the physical device's stock app observation for the full check. [Live acceptance checklist](live-acceptance.md) · [Receipt format](../product/acceptance/README.md)

```sh
scripts/test-power
```

Run from the repository root on Linux with Python 3.10+. The device fixtures model a scoped verifier that the shipped gateway does not implement.
