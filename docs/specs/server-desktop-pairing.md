# Server–desktop pairing: who tells whom which URLs

Status: plan v2, 2026-10-28, after an adversarial review (12 findings; the
v1 draft's GrowthBook-subpath, topology-inference, discovery and dry-run
designs were wrong and are gone). Owner direction (Ben): learner-server and
learner-desktop are always installed together, on the same machine or on two;
GrowthBook runs and is hosted with learner-server, so its link is dynamic like
every other server URL.

## The two configurations

| | same-machine | remote (today: Mac → ovh) |
|---|---|---|
| API the desktop uses | `http://127.0.0.1:3010` | `https://<origin>/learner-api` |
| Web UI | `http://127.0.0.1:3010/` (the API serves the built web) | only when the operator publishes one behind its own human auth (`LEARNER_WEB_URL`); null otherwise |
| GrowthBook | `http://127.0.0.1:3200` (UI) + `:3201` (API), loopback-bound | only on its own origin behind a gate (`LEARNER_GROWTHBOOK_URL`); null otherwise |

Why remote web and GrowthBook are opt-in, not rendered: the Learner has no
human sign-in of its own (the dev box's `/learner/` rides biztools' gate,
`deploy/nginx/learner.conf`), and a fresh GrowthBook gives its owner account
to the first visitor. Publishing either for a stranger without a gate makes
it world-admin. GrowthBook also cannot live under a subpath without the
root-level aliases and header map this box uses; a stranger's install gets
its own origin or nothing. The dev box keeps its existing, gated URLs by
setting the two variables.

## One source of truth

`LearnerConfig.endpoints`, computed in `config.ts` (the only env reader):

- `LEARNER_PUBLIC_API_URL` — the URL clients use for the API. Default
  `http://127.0.0.1:<port>`. The topology is DERIVED: loopback host ⇒
  `same-machine`, anything else ⇒ `remote`. No separate enum to drift.
- `LEARNER_WEB_URL` — default `<api>/` when same-machine and the API serves
  a web build, else null.
- `LEARNER_GROWTHBOOK_URL` / `LEARNER_GROWTHBOOK_API_URL` — default null; the
  installer sets them for a loopback GrowthBook.
- Every URL is validated (absolute http/https, no credentials, query or
  fragment); a bad value fails startup.

Better Auth's `LEARNER_BASE_URL` stays separate: it is the human-session
origin, not the client API URL, and on the dev box they differ.

## Server → desktop

- `GET /api/health` (both runtimes) gains `product: 'learner-server'` and
  `contract: 1`. Nothing else is exposed unauthenticated: no version, no hash.
- RPC `getPairingEndpoints` (scope `device`, input `{ clientId }`, own device
  only): `{ topology, contract, serverVersion, endpointsVersion, api: {
  rpcBase, health }, web | null, growthbook: { app, api } | null, device: {
  pairingState, lastPairing } }`. `endpointsVersion` is a hash of the
  advertised URLs.
- `recordAppHeartbeat` output gains `endpointsVersion`, so the desktop
  refetches within one heartbeat after the server is reconfigured.

## Desktop → server

`recordAppHeartbeat` input carries `pairing: { apiUrlInUse,
endpointsVersionHeld, hostname, services: [{ name, url }] }`, stored on the
device row (`services` are display-only; the server never calls them).
`pairingState`: `ok` (apiUrlInUse is the advertised API URL and the version
is current), `stale` (version behind), `mismatch` (apiUrlInUse is not the
advertised API URL — e.g. the desktop goes through a tunnel the server does
not know about), `unknown` (no pairing report yet). No peer-address or
forwarded-header inference.

## Trust and keys

- No discovery. The API URL the user types into the desktop, and pairs
  against, is the trust anchor: the desktop pins it and never sends the key
  to another origin. If an advertised `api.rpcBase` differs from the pinned
  one, it asks the user; advertised web and GrowthBook URLs are
  open-in-browser only.
- The key comes only from device authorization (Pairing, below). There is no
  pairing file, code or link any more (removed in ALL-228, no shim).

### The web UI inside the app

The app (`apps/web/src-tauri`, packaged by `pikku app native`) bundles `apps/web`, so its pages run on
`tauri://localhost` (macOS, Linux) or `http://tauri.localhost` (Windows) and the paired server is another origin:

- The app's Rust side keeps the device key in the keychain. With it, on the pinned API URL, it calls
  `createWebSession({ clientId })` (scope `device`, its own id only), which answers `{ token, expiresAt }`: an hour as
  the device's owner, the learner whose mastery the device already reads (`masteryLearnerFor`: the first
  `LEARNER_ADMIN_EMAILS` account).
- The page (`apps/web/src/lib/native.ts`) gets `{ apiBase, token, expiresAt }` from the `web_session` command, holds it in
  memory only and calls `/rpc` with `Authorization: Bearer`, no cookies. It never sees the key. It asks for a new
  session in the last minute, or once after a 401.
- `deviceWebSession` (`auth.ts`) checks the session on every request. It ends an hour after its creation and is never
  extended. It names the key that opened it (`session.device_key_id`, `ON DELETE CASCADE`), so it also ends when that
  key is revoked, replaced, disabled or expired.
- It holds its owner's scopes: while its key lives, a paired device can do what the owner can do in the web UI. It
  approves no device (`decidePairing` refuses it, so `/learner/device` stays in the browser) and, as a bearer, reaches
  nothing under `/api/auth`: no API key, no list of sessions. A test device, the CI minter, a pairing session and
  another web session cannot open one.
- The server allows exactly those two origins, without credentials (`appOrigins`, Pikku's `cors`).
- `/learner/app/status` and `/learner/app/settings` (pairing) exist only in the app.

## Installer

`./install.sh` (ALL-276) is the guided install of a whole server and its clients;
it runs from the standalone build and writes the same endpoint keys. The script
below only renders the endpoint configuration, and is what adds GrowthBook.

`bun scripts/install.ts --api-url URL [--growthbook] [--out DIR]` renders,
into `--out` (default `./install-out`, never `/tmp`), and changes nothing:

- `learner.env.fragment` with the endpoint keys (merged by hand or by
  `--apply` into `/etc/learner/learner.env`, never touching other keys);
- `deploy/growthbook/docker-compose.yml` + `growthbook.env`
  (`growthbook/growthbook` pinned image, ports bound to 127.0.0.1,
  `APP_ORIGIN`/`API_HOST` from the same values as the env fragment), when
  `--growthbook`;
- remote: `nginx-learner-api.conf`, a copy of the shipped
  `deploy/nginx/learner-api.conf` (machine routes only, no human gate).

`--apply` writes the env fragment and starts GrowthBook; it refuses if a
GrowthBook already listens on the ports. Key minting is a separate,
explicit `mint-api-key.ts` step.

Not in this round, stated plainly: a macOS user-mode install of the server
(launchd agents, Homebrew Postgres, Docker Desktop). The same-machine
CONFIGURATION is fully supported and tested (on Linux); packaging the server
for a Mac is the next piece.

## Tests

- **Unit:** endpoint derivation — both topologies, defaults, overrides,
  every invalid input; `endpointsVersion` stable and sensitive; pairing
  state for each case.
- **Integration (learner_test):** heartbeat with `pairing` is stored;
  `getPairingEndpoints` needs scope `device`, refuses another device's id.
- **E2E (`bun run e2e:desktop`, `scripts/e2e-desktop.ts`; it replaced the
  gate's `pairing` stage and `scripts/pairing-server.ts` in ALL-228):** the
  real Linux desktop app pairs against a real API and worker on a throwaway
  Postgres, in both configurations, with the checks below.
  - same-machine: API on loopback; approve, deny, expiry and a second approval
    of one code; pairing again; heartbeats → `ok`; a new `endpointsVersion` is
    fetched; the mastery feed of a `ci-*` device; the hook install.
  - remote: a throwaway `nginx -c` running the SHIPPED
    `deploy/nginx/learner-api.conf` on a high port in front of the API, with
    `LEARNER_PUBLIC_API_URL` pointing at it; the same pairing through nginx; a
    transcript upload; an app pinned to the loopback URL → `mismatch`;
    `/api/health` has exactly the keys `{ok, product, contract, db, role,
    uptime}`; `/api/auth` but for device code and token, and a REST route, get
    nginx's 404; a bad-token Read.ai delivery reaches the API's 401.
  - SIGKILL and SIGTERM between approval and exchange, between the key issued
    and stored, during an upload and between heartbeats.
  - the test device is revoked at teardown and the revoke is VERIFIED through
    the API: the old key gets 401 and `revokeTestDevice` answers `false`.
- **Installer render test:** output for both topologies; the env fragment and
  compose env agree; the remote snippet is byte-identical to the shipped file.
- Every new test gets an adversarial review with mutations before merge.
  Round 1: 27 mutations, 7 survived; each survivor now has the check above,
  and the two must-fix ones (nginx catch-all, revoke) were re-run and caught.
  The new checks also found two bugs in the framework runtime: an invalid API key was a
  500 (Better Auth's `APIError` had no status mapping) and a bad-token Read.ai
  delivery was a 500 on an install without a habits database.
- Not covered: the advertised web and GrowthBook URLs are not loaded (the
  installer render test compares the GrowthBook ones); the `stale` state end to end (unit only); `localhost` vs
  `127.0.0.1` counts as `mismatch` (only trailing slashes are normalised).

## Pairing and CI test devices

Round 2 (2026-11-12) asked for at most one paste and for the desktop's heavy
tests to run against the real server as a separate, cleaned-up test device.
Round 3 (ALL-228, 2026-12) replaced the paste with Better Auth's
`deviceAuthorization` plugin (RFC 8628): the desktop shows a code, an admin
approves it in the web app, and nothing secret is ever copied by a person.
Everything below is Better Auth or a Pikku function with a wiring; no ad-hoc
REST, and `/api/health` is unchanged.

### Pairing (device authorization)

The wire is in the contract (`packages/contract/src/learning/desktop.ts`,
`DEVICE_AUTH`, and the `deviceAuth` block of `contract.json`):

1. The desktop calls `POST /api/auth/device/code { client_id }` (no auth).
   `client_id` is the device's own id (`DesktopClientId`; a `ci-<runId>-<8 hex>`
   id is a test device). It gets `{ device_code, user_code,
   verification_uri, verification_uri_complete, expires_in, interval }` and
   shows the user code (and, when the server publishes a web app, the link).
2. An admin opens `<web>/device?user_code=…` (`ApproveDevice.tsx`), signed in
   or behind the shipped gate, and approves or denies through the RPC
   `decidePairing` (below). A test device's code is approved by
   `createTestDevice` instead (below).
3. The desktop polls `POST /api/auth/device/token { grant_type, device_code,
   client_id }` every `interval` seconds: `authorization_pending`,
   `slow_down`, `access_denied`, `expired_token`, then `{ access_token }`.
4. The access token is a PAIRING session: Better Auth creates it for the
   approver, `databaseHooks.session.create` marks it with the client id, and
   `pairingSession` ends it 10 minutes after its creation, whatever its stored
   expiry says (Better Auth's `getSession` slides that on use). The middleware maps it to the single scope
   `pairing` (confined, below), never to the approver's own scopes.
5. With `Authorization: Bearer <access_token>` the desktop calls
   `exchangeDeviceSession({ clientId })` → `{ clientId, apiKey }`. The key is
   minted by the shared `mintMachineKey` (`devices.ts`); then, in one
   transaction holding the device's user row and the pairing session's row,
   every other key of the device is revoked. Of two exchanges at once, on one
   session or two, the second to get the user row finds its key revoked,
   revokes nothing and answers 503, which the desktop retries. The exchange
   is repeatable on the same session: a desktop that died before storing the
   key, or lost the reply, calls it again and gets a new key, the old one
   revoked, with no second approval. A crash between the mint and the commit
   leaves an extra key that the retry revokes (crash test in
   `test-devices.integration.test.ts`). The device always ends with exactly
   one live key.
6. Once the key is stored, the desktop calls `confirmDeviceKey({ clientId })`
   with the same Bearer: the pairing session is deleted, and no exchange can
   replace the key after it (401; an exchange racing the confirm drops its own
   key). A 401 on the confirm means an earlier confirm got through. A session
   never confirmed ends at its 10-minute cap.

Who may reach what under `/api/auth` (`hooks.before` in `auth.ts`):

| Path | Who |
|---|---|
| `/device/code`, `/device/token` | anyone (they hand out nothing until an approval); `/device/code` refuses `user_id` |
| `/device`, `/device/approve`, `/device/deny` | a signed-in admin, for a non-`ci-` client id; the `ci-mint` principal (as a server-side session, see createTestDevice), for a `ci-` id only. A request that names a code in both the query and the body is refused (400) |
| anything, with `x-api-key` | `get-session` only (unchanged). A key's owner approves through `decidePairing` |
| anything, with an `Authorization` header over HTTP | nothing: a pairing token reaches only `/rpc/exchangeDeviceSession` and `/rpc/confirmDeviceKey` |

Through the shipped nginx (`deploy/nginx/learner-api.conf`) only
`POST /learner-api/api/auth/device/{code,token}` is public; approval happens in
the web app, behind its own human gate, or by an RPC call with an admin's key.
`LEARNER_PAIRING_CODE_TTL_SECONDS` (default 600) sets the code's lifetime.

`mint-api-key.ts` keeps `<email> [--out]` (machine keys), `--ci-mint`
[`--revoke`] and `--device <id> --revoke`; it no longer mints device keys.
`--revoke` needs one of those two: with a plain email it is refused.

### Confined credentials

Three principals hold a scope that CONFINES them (`CONFINED_SCOPES` in
`middleware/learner.middleware.ts`: `ci-mint`, `device:test` and `pairing`): `checkAccess` refuses every external call by such a
session to a function that names no scope; Pikku's own scope check does the rest (`device:test` and
`device:test:mastery` sit below `device`, so a paired device holds them too). A new
function is closed to them until it names one; the test enumerates Pikku's function meta.

| Principal | User | Scopes | May call |
|---|---|---|---|
| CI minter | `ci-mint@ci.learner.invalid` (`mint-api-key.ts --ci-mint`, prints the key once) | `ci-mint` | `createTestDevice`, `revokeTestDevice`, `seedMasteryGain` |
| Pairing session | the approver's user, a 10-minute bearer session marked `pairingClientId` | `pairing` | `exchangeDeviceSession` and `confirmDeviceKey` for its own client id |
| Test device | `ci-<runId>-<8 hex>@devices.learner.invalid` + a live `learner_test_devices` row | `app`, `test-device` | `recordAppHeartbeat`, `getPairingEndpoints`, `getMasteryNotifications`, `recordNotificationFeedback`, `getSpeakingCoachDesign` |

A real device key (scope `device`, not confined) also reaches the Learning hook's transport
(`beginLearningFeedbackTurn`, `submitLearningTurnFeedback`, `getLearningFeedbackCatalog`,
`getLearningHookContext`, `recordLearningFeedbackTrace`, `recordLearningHookHealth`,
`notifyLearningTranscriptChanged`), so the Claude Code hook on the paired Mac can teach there.
Those functions list no scope; each chooses the learner in its body (`hookLearnerFor`), which
refuses a test device and a sign-in with no scope. Threat: a leaked device key can now also write
provisional live turns for the learner and read the teaching context built from the learner's
mastery, which it could already read through `getMasteryNotifications`.

A test device reads and writes ONLY its own device user's mastery
(`masteryLearnerFor`), where a real device key reads the learner's. Its key
stops working (401) the moment its row is expired or revoked, before any sweep.

### RPCs

- `decidePairing({ userCode, action: look-up | approve | deny })` → `{ user_code,
  status, client_id? }`, scope `admin`: what the approve page calls. The caller's
  OWNER decides, by session or API key: behind the shipped gate
  (`deploy/nginx/learner.conf`) the page's credential is an admin's key. So an
  admin-owned key can approve a real desktop, as it could through the removed
  `pairDesktop`; a non-admin's, a device's, a test device's and the ci-mint key
  get 403, and no one approves a `ci-` code here. It approves through the
  plugin's endpoints and their guard, signed in for 60 seconds like
  createTestDevice (`asApprover`). A code the plugin refuses is a 422 in its words.
- `createTestDevice({ userCode, ttlMinutes: 1..120 = 60 })` → `{ clientId,
  expiresAt }`. The test device has already asked for a code with its own
  `ci-<runId>-<8 hex>` client id; the CI minter passes the user code. The
  function claims the code (`deviceVerify`), refuses a non-`ci-` client id,
  then in one transaction under an advisory lock refuses (429) past 10 live
  test devices or 30 created in the last hour and inserts the user and the
  `learner_test_devices` row (an existing live row for that id is reused, a
  revoked one refused), and approves the code (`deviceApprove`). The device
  then polls and exchanges like a real desktop; the key is minted at the
  exchange, for the test row's user only: if a sweep or revoke purged it in
  between, `exchangeDeviceSession` refuses (404) instead of recreating the
  user, which would have held a plain, unconfined `app` key (review B1). A
  crash before the exchange leaves a keyless row the sweep removes at TTL.
  Better Auth cannot approve with an API key (the api-key plugin's session
  is not the authoritative session the approve endpoint reads), so the
  function signs in a 60-second `ci-mint` session server-side, approves
  through the plugin's own endpoint with it and deletes it in `finally` (`asApprover`). Defense in depth: a `ci-` device user
  with no test row gets no session at all, and the purge removes any user whose
  email is a revoked device's, whatever its id.
  Key names (`device:<clientId>`, up to 70 chars) need Better Auth's api-key
  `maximumNameLength: 80`: its default 32 refused any runId past 13 chars.
- `revokeTestDevice({ clientId: /^ci-…-[0-9a-f]{8}$/ })` → `{ revoked }`. The
  same `{ revoked: false }` for an unknown id and for a real device's id.
- `seedMasteryGain({ clientId, conceptId? })` →
  `{ clientId, conceptId, runId, completedAt }`, one 50 → 65 gain written for the test
  device's own user on EXISTING concepts it has no reading of (concepts are
  global: never created). Refused (404, one message for unknown and real ids)
  unless the row is live; 422 when too few unread concepts are left. See Seeding.
  `bun run e2e:desktop` uses this path over HTTP (a ci-mint key on its
  throwaway database, createTestDevice, seedMasteryGain, revokeTestDevice):
  one seeder, not two.
- `getSpeakingCoachDesign({})` → `{ experimentId, trackingKey, name, status,
  phase, variations, metrics, variables }` (scope `device`, test devices allowed):
  `exp_speech_coach_settings_v1` read from GrowthBook's REST API with a READ-ONLY
  key (secret `LEARNER_GROWTHBOOK_READ_KEY`, read through Pikku's `secrets`; the
  units load it from `/etc/learner/growthbook-read.env`, an optional `EnvironmentFile`;
  optional `LEARNER_GROWTHBOOK_READ_URL`, default `http://127.0.0.1:3201`).
  5 s timeout per call, 5 min cache (a failure is answered from it for 60 s, so
  an outage costs one wait), ids path-encoded, 503 with the reason when unconfigured or
  unreachable. Never the admin key; nothing but those fields.
- Schedule `learner-test-device-sweep` (`*/5`) → `sweepTestDevices`: revokes
  expired rows and purges every revoked one; tombstones older than a day go, and
  pairing codes an hour past their expiry (until then a poll answers `expired_token`).

### Seeding (what learner-desktop's MasteryE2E asserts)

The desktop's feed job must see, for a seeded test device: one new notification,
exactly the seeded `runId` and `conceptId`, "▲ 50% → 65%", a non-null learner
quote; nothing past its cursor; `getBaselineStatus` answering (its `coach` half
is null for a test device: that is the real learner's habits database); feedback
`opened` recorded once and idempotent on replay.

A single 50 → 65 is correctly NOT a gain on the real rule, for two reasons, and
the pre-existing harness seed (one uncited, unreplicated 50 → 65, 0b86756) does
not get past either: it predates the prior-blind rule and NEWS, and on main it
is not announced at all.
1. The chance gate counts sittings: Σd ≥ 2.326·√Σd² over the 30-day window's
   sittings needs at least six all-gain sittings (one sitting: d ≥ 2.326·d).
2. The gain's noise margin and drift clearance read two MEASURED inputs: σ_e
   (a new learner's is the fallback, without replicate credit, which puts the
   margin near 19 points) and the grader's drift interval (the weekly panel:
   none on a fresh database, so no gain passes anywhere there).

So the `gain` seed writes the history a real learner leaves, and the feed reads a
test device with a DECLARED calibration; the rule's SQL is untouched.
- History: six earlier uncited gains (40 → 70), one per sitting an hour apart, on
  six other concepts: they are the sittings the chance gate counts, and, uncited,
  they are not news and are never shown. Then on the target a 50 % measurement
  a day ago and, a minute ago, a cited 65 %. Every measurement is four prior-blind
  gradings (a replicate plan and its `combineReplicates` summary). Runs carry no
  grader model, so the grader-noise and drift-panel queries (which filter on it)
  never read them; grader noise excludes them because seeded runs carry no grader model.
- Calibration (`TEST_DEVICE_GAIN_RULE`, passed through `masteryNotifications`'
  existing `rule` parameter only when the session is a test device): σ_g the
  fallback 6.74, σ_e 3 with replicate credit, drift [0, 0]. The margin for 4
  gradings against 4 is then 11.1 points, so +15 is a gain.
- Proof it is not a bypass: the same rows read with the real calibration give no
  notification; with four earlier sittings instead of six the chance gate
  suppresses the gain (mutation-checked); and no other learner's feed sees them.
- A second kind would be an added optional `kind` field, not a new function.

### Storage (migration 0040)

`learner_test_devices(client_id PK CHECK ^ci-, user_id UNIQUE, run_id,
expires_at, created_at, revoked_at)`; the row IS the test flag. Revoke is two
statements in one transaction: mark the row (`revoked_at`, which waits on a
seed holding it `FOR UPDATE`), then purge, keyed only by revoked rows' user ids
and only when the user's email is `<client_id>@devices.learner.invalid`:
notification feedback → receipts → runs (their cascades), `apikey`, device row,
`user` (sessions, accounts cascade). The purge runs again on every sweep, so a
heartbeat that lands after a revoke is removed within one tick (feedback cannot
land: its FK to the deleted receipt refuses it). The assessment tables'
immutability trigger gains one exception, beside the curriculum purge's: under
`SET LOCAL learner.test_device_purge = 'on'` it admits deleting a run or receipt
only when the run's user is a REVOKED test device, so the database itself
refuses any other row. `learner_test_user(user_id)` is the one predicate for
cross-user reads.

### Out of every real query

Product reads are per learner (the owner's user id): feed, progress, baseline,
statistics, drift panel, both GrowthBook mastery fact tables (`user_id =` the
owner). Habit and call facts (`habits` DB) cannot receive test data: those RPCs
are closed to test devices. Cross-user reads take `NOT learner_test_user(..)`:
`getLearnerDesktopStatus`
and `graderNoise` (seeded runs also carry no
grader model, which it and the drift panel filter on).

### Threat model

| Threat | Bound | Test |
|---|---|---|
| Leaked ci-mint key | approves only `ci-*` codes; creates ≤10 live / 30 per hour test devices, each confined as below; revokes and seeds test devices only; every other RPC 403 | registry sweep; cap; real-device revoke/seed refused |
| Leaked test-device key | its own heartbeat, endpoints, its own seeded mastery; never the owner's feed or feedback, no uploads, no habits; dead at TTL | owner run not visible, feedback on owner run `recorded: false`, uploads 403, expired key no session |
| TTL sweep vs a live run | the run sets its TTL (≤120 min); the key dies at TTL whether or not the sweep ran | unexpired device untouched by sweep |
| Revoke vs in-flight writes | seed: row lock; heartbeat: purged again next sweep; feedback: FK refuses | seed after revoke refused; late device row purged; seed racing revoke leaves no row (S3) |
| Purge vs the key mint (B1) | the mint never creates a test device's user; a `ci-` device without a test row has no session; the purge takes users by the device's email | sweep forced between commit and mint: 404, no user, no key; a recreated user's key has no session and is swept |
| Concurrent creates | the advisory lock makes the caps exact | 25 at once: exactly 10 succeed, the rest 429 |
| A row naming another user | purge and trigger both require the user's email to be `<client_id>@devices…` | trigger refuses a real user's and a live device's readings under the GUC; a poisoned revoked row leaves its user and key |
| Seeding a real device | refused in SQL (`INSERT … SELECT` from a live test row) | real id → 404, nothing written |
| Seeded rows reaching real statistics | no grader model (grader noise reads `d.model = LIVE_GRADER_MODEL` only); the declared calibration applies to test-device sessions only | grader noise unchanged by a seed; real-rule read of the seed is empty |
| Keys in logs/URLs | no key travels in a URL or a paste; the server logs only client and key ids; the user code is short-lived and useless without an admin's approval | functions' log lines carry no key |
| Code phishing (an attacker's code shown to the admin) | the approve page names the client id before approving; approval needs an admin's session or key; codes expire (`LEARNER_PAIRING_CODE_TTL_SECONDS`) | non-admin, device-key and ci-mint approval of a real id 403 |
| Stolen device code or access token | the access token reaches only the exchange and confirm for its own client id and lives until the confirm (10 minutes from its creation at most, however often it is used); a thief's exchange revokes the device's key, which the device sees as a 401 and pairs again; Bearer is refused on `/api/auth` over HTTP | pairing session reaches no other function; exchange after the confirm 401; exchange and confirm past the deadline 401 |
| Approving twice / retrying the exchange | a code is approved once; each exchange revokes every other key | approve twice refused; exchange twice: one key, the second; two at once, on one session and on two: one key, the 200's; crash after mint: one key; app killed between key issued and key stored (e2e check 8): one key, no second approval |
| Re-pairing | the exchange revokes the device's earlier keys | old key 401 after re-pair |
| Enumerating client ids | revoke/seed answer identically for unknown and real ids; a device key gets the same 403 for any other id | — |
| Better Auth `/api/auth/*` with any API key | a `hooks.before` refuses every request carrying `x-api-key` except `get-session`: no self-minted keys, no rename. `get-session` answers only with the caller's own identity and is NOT a liveness check: it still answers 200 for an expired test key or a ghost `ci-` key that `/rpc` refuses with 401 | `api-key/create` and `update-user` 403 with a test-device key, `get-session` 200 |

Not built: the desktop side; a GrowthBook read key (the owner creates one,
role `readonly`); rotating `ci-mint` other than by
`--ci-mint --revoke` then `--ci-mint`.
