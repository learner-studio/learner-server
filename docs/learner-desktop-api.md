# learner-desktop ⇄ learner-server API

Status: **live** since 2026-10-22. The server (`packages/`) and the macOS app (`apps/desktop`) are both in this
repository. The app talks to the server only over **HTTPS RPC with a per-device API key**.

## Transport: HTTPS over TCP. Not UDP.

- Every payload is a record that must arrive **exactly once**: habit events,
  call transcripts and conversation documents. UDP drops, duplicates and
  reorders packets, so reliability, ordering and dedup would all have to be
  rebuilt on top of it. HTTPS plus idempotency keys already gives that.
- The latency-critical loop (speech → 30 s/60 s cue → Pavlok) runs **entirely
  on the Mac** and never crosses the network. What gets uploaded afterwards is
  a few KB per minute, so latency doesn't matter.
- The server exposes only TCP 80/443 through nginx (ufw allows UDP for mosh
  only). Corporate and hotel networks often block UDP.
- If a lower-latency transport is ever wanted, HTTP/3 (QUIC, which runs over
  UDP) can be enabled in nginx with no change to the API.

## Wire format (already in production for the CLI hook)

- `POST https://dev.biztoolz.app/learner-api/rpc/<name>`
- Headers: `content-type: application/json`, `x-api-key: <device key>`
- Body: `{ "data": <input> }`. The response is the output JSON. A non-2xx
  response has the body `{ "message": … }`.
- Health: `GET https://dev.biztoolz.app/learner-api/api/health` → 200
- The schema source of truth is `packages/contract/src/rpc.ts`.
  The generated JSON Schema is `packages/contract/contract.json`
  (`bun run contract:json`). The macOS app keeps its own copy in `apps/desktop/contract/`
  (`PINNED_COMMIT` names the commit it was taken from), and its `ContractTests` check
  what the app sends and reads against that copy.
- Body limit: 20 MB at nginx. Keep each request under 4 MB; that is already
  the `uploadTranscript` cap.

## Auth

- Each device gets its own API key with the narrow scope **`device`**, minted on
  the server (Better Auth apiKey plugin). It is not an admin key. A lost
  laptop means revoking one key.
- The app stores the key in the **macOS Keychain**, not in `.env` or a plist.
- `clientId` (`^[a-z0-9][a-z0-9-]{0,62}$`, for example `ben-mbp`) names the
  device in every write.

## RPCs

All writes are **idempotent**. The client generates the id and the server
ignores a duplicate, so retrying after a timeout is always safe.

| RPC | Status | Input → Output |
|---|---|---|
| `recordHabitEvents` | **new** | `{ clientId, events: HabitEvent[1..500] }` → `{ accepted, duplicates }` |
| `recordCallTranscripts` | **new** | `{ clientId, calls: CallTranscript[1..50] }` → `{ accepted, updated }` (upsert on `sessionId`; the row adopts the sent `callId`). The device's `learner` flags are ignored: the server re-attributes every line with the same rules as `recordCalls`, and a meeting the Read.ai webhook already delivered is set aside, so the Mac app can keep uploading without double grading. |
| `recordCalls` | **new**, provider-neutral | `{ clientId, calls: ({ format: 'readai', payload } \| { format: 'speech', source, call: { sessionId, lines: [{ speaker, text, at, endAt? }], … } })[1..20] }` → `{ accepted, updated, unchanged, notGraded, duplicates }`. The client sends raw speech with no learner flag; the SERVER attributes the learner's lines (identity names/emails from `saveCallIdentity`, a person's per-call choice, or elimination; see `attributeSpeakers`), sets aside a meeting another source already delivered (`duplicates`), and runs the same store → spool → grading path as `recordCallTranscripts`. A new provider is one adapter in `packages/core/src/lib/learning/call-ingest.ts`. biztools forwards every Read.ai delivery here as device `biztools`. Prefer this over parsing on the device. |
| `archiveConversationDocuments` | **new** | `{ clientId, documents: { documentId, source, title?, occurredAt, contentSha256, text, metadata }[1..50] }` → `{ accepted, unchanged }`. The server owns the bank name and does the retaining. |
| `recordAppHeartbeat` | **new** | `{ clientId, appVersion, screenpipeVersion, captureState, outboxDepth, lastSentAt, lastVaultExportAt, pairing }` → `{ serverTime, endpointsVersion }`. Sent every 5 min, so silence becomes visible. |
| `getPairingEndpoints` | **new** | `{ clientId }` → every URL the server advertises (`api`, `web`, `growthbook`, each null when not published), `topology`, `uploader.required`, `endpointsVersion`, and the server's view of this device (`pairingState`). See **Pairing** below. |
| `getSpeakingCoachDesign` | **new** | `{}` → the deployed Speaking Coach experiment's design (variations, metrics, variables), read from GrowthBook with a read-only key, cached 5 min (a failure 60 s); 503 naming the cause when GrowthBook is down or unconfigured. |
| `createTestDevice` / `revokeTestDevice` / `seedMasteryGain` | **new**, `ci-mint` key only | CI test devices: `createTestDevice({ userCode })` approves a `ci-*` device's pairing code and creates its confined, expiring row; revoke deletes it and every row it wrote; a seeded gain ("▲ 50% → 65%" through the real feed and its chance gate) for the toast → open → feedback path; `getBaselineStatus` is open to test devices too (`coach` null). See docs/specs/server-desktop-pairing.md. |
| `exchangeDeviceSession` | **new** (ALL-228), pairing session only | `{ clientId }` → `{ clientId, apiKey }`: the device's long-lived key for the bearer token device authorization returned; repeatable (each call revokes the last key) until `confirmDeviceKey`. See **Pairing** below. |
| `confirmDeviceKey` | **new** (ALL-228), pairing session only | `{ clientId }` → `{ clientId }`: after the key is stored, signs the pairing session out. |
| `beginLearningFeedbackTurn`, `submitLearningTurnFeedback`, `getLearningFeedbackCatalog`, `getLearningHookContext`, `recordLearningFeedbackTrace`, `recordLearningHookHealth`, `notifyLearningTranscriptChanged` | exists, open to a paired device since 2026-11-17 | The Claude Code hook's transport (`clients/hook`). With a device key they read and write the learner's live turns, as `getMasteryNotifications` reads the learner's mastery (`hookLearnerFor`); a test device and a scopeless sign-in are refused. `notifyLearningTranscriptChanged` does nothing for a device: its transcripts arrive through `uploadTranscript`. Install with `bun clients/hook/src/install.ts --server-url … --key-command-json …`. |
| `uploadTranscript` | exists | Offset-addressed Claude/Codex `.jsonl` chunks, `≤ 4 MB` each. Use it only if the Mac's own agent transcripts should feed Learning. |

`HabitEvent` is the `habit_events` row in camelCase:

```
eventId (uuid, client-generated)  sessionId  callApp  callCategory
timestamp (ISO-8601, when spoken; audio clock where available)
habitType  treatmentArm  turnDurationSec  wordsSpoken
warningFiredAtSec?  shockFiredAtSec?  latencyToYieldSec?
breached30s (bool)  breached60s (bool)  wasRewarded (bool)
metadata (object; includes measurement, gap_duration_sec, coach settings,
          capture_phase, screenpipe_version, screenpipe_app_version)
```

- `warningFiredAtSec` / `shockFiredAtSec` are **not timestamps**. They are the
  streak length in seconds at which the cue fired (`number | null`), stored in
  the existing `warning_fired_at` / `shock_fired_at` columns.
- `timestamp` must be ISO-8601 with an offset (the client normalizes to UTC
  `Z`). Anything else is a `400`.
- `habitType`, `callCategory` and `treatmentArm` are free strings, not enums.
  Values seen so far: `monologue_streak`, `pavlok_intervention`,
  `monologue_duration`; `solo`, `work`, `client`, `demo`, `device_test`; arms
  include `manual_test`. Analysis filters these; the writer accepts them all.
- `metadata.capture_phase` equals the GrowthBook phase name (e.g.
  `screenpipe 2.7.116 / engine 0.4.52`).

The booleans become booleans on the wire. The server converts them to the
existing integer columns, so GrowthBook queries stay unchanged.

`CallTranscript` is the `call_transcripts` row in camelCase (`callId` uuid,
`eventTime`, `participants`, `benPresent`, `benSpoke`, `isDemo`, `cleanTranscript`, …).
`cleanTranscript` is stored verbatim and never parsed. Grading reads only
`utterances`: `[{ speaker, text, at, learner }]`, in spoken order. The device
attributes speakers, and `learner` is true only for the learner's own lines
(an unattributed speaker is false). The server merges consecutive lines by one
speaker. Each learner turn is graded with the lines spoken just before it, the
way a chat reply is graded with its prompt. A call with no learner line is
stored but not graded.

Error statuses the client must handle:
- `400` or `422`: a schema rejection. Do not retry. Log it and park the record.
- `401` or `403`: a bad or revoked key. Stop sending and show `🔑` in the tray.
- `413`: the batch is too large. Halve it and retry.
- `429` and `5xx`: retry with exponential backoff and jitter, from 2 s up to
  a 5 min cap.

## Client behaviour (learner-desktop)

- **Outbox, not a live connection.** Trial rows are written to
  `~/.ai-aggregator/behavior_experiments.sqlite` first. The app's Outbox job
  drains unsent rows in batches every 8 s. The coaching loop never waits on
  the network.
- **Offline-tolerant.** The outbox can grow for days. The tray shows its depth
  (`📤 n`), and the heartbeat reports it.

## Pairing: which URLs each side uses

**Device authorization (RFC 8628, Better Auth's plugin).** The desktop asks for a code, an admin approves it
in the web app, the desktop gets a short pairing session and exchanges it for its key. No key or code is ever
pasted, linked or written to a file:

1. `POST <apiUrl>/api/auth/device/code { client_id }` → `{ device_code, user_code, verification_uri,
   verification_uri_complete, expires_in, interval }`. Show `user_code` (and the link, when the server publishes a web).
2. An admin approves at `<web>/device?user_code=…`.
3. Poll `POST <apiUrl>/api/auth/device/token { grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
   device_code, client_id }` every `interval` s: `authorization_pending` / `slow_down` (wait longer) /
   `access_denied` / `expired_token` (start again), then `{ access_token }`.
4. `POST <apiUrl>/rpc/exchangeDeviceSession { clientId }` with `Authorization: Bearer <access_token>` →
   `{ clientId, apiKey }`, the device's other keys revoked. Keep the token until step 5: if the app dies before the
   key is stored, it calls the exchange again and gets a new key (the earlier one revoked), with no second approval.
   Retry a 503 the same way. The token works for 10 minutes from its issue; after that both calls answer 401.
5. Store the key (keyring), then `POST <apiUrl>/rpc/confirmDeviceKey { clientId }` with the same Bearer →
   `{ clientId }`: the pairing session is signed out; forget the token. A 401 here means an earlier confirm got
   through. Re-pairing revokes the device's earlier key.

The paths, bodies and errors are `DEVICE_AUTH` and friends in `@learner/contract` (and `deviceAuth` in
`contract.json`). The desktop must not log the token or the key.

The macOS app does not do this yet (ALL-231): it still reads the pairing file and code that ALL-228 removed from
the server, so today it runs only on a device key it already holds or one stored in its Keychain by hand.

Spec and rationale: `docs/specs/server-desktop-pairing.md`. Two configurations:
the server on the same machine as the desktop (API on loopback), or remote
(API behind nginx on a public origin). The server derives which from its
advertised API URL (`LEARNER_PUBLIC_API_URL`; loopback means same-machine).

- **Trust anchor.** The API URL the user pairs against: the desktop pins it
  and never sends the key to another origin.
- **Before the key:** `GET <apiUrl>/api/health` answers `product: 'learner-server'`, `contract: 1`.
- **Server → desktop:** `getPairingEndpoints`. A null `web` or `growthbook`
  means this install publishes none to this client. `uploader.required` is
  true when remote: the server cannot read that machine's CLI sessions.
- **Desktop → server:** `recordAppHeartbeat` takes `pairing:
  { apiUrlInUse, endpointsVersionHeld, hostname, services }` and returns
  `endpointsVersion`; refetch `getPairingEndpoints` when it changes. The
  server's verdict is `pairingState`: `ok`, `stale` (refetch), `mismatch` (the
  desktop uses a URL the server does not advertise), `unknown`.
- **E2E:** `bun run e2e:desktop` (`scripts/e2e-desktop.ts`) builds the Linux
  desktop app and pairs it, headless, against a real API and worker on a
  throwaway Postgres, in both configurations (remote behind a throwaway nginx
  running the shipped `deploy/nginx/learner-api.conf`). The API and worker
  start as the shipped `deploy/systemd` units start them (NODE_ENV=production,
  no virtual-user opt-in); the approving admin's session cookie is minted with
  the throwaway server's secret, as a Google sign-in would leave it.

## Server behaviour (learner-server)

- The `habits` database is GrowthBook's datasource. The server is its only
  writer (`LEARNER_HABITS_DATABASE_URL`); GrowthBook reads it with a read-only role.
- New functions follow the existing pattern
  (`packages/functions/src/functions/learning/*.function.ts`, `expose: true`,
  `scopes: ['device']`), and are added to `packages/contract/src/rpc.ts`.
- `getLearnerDesktopStatus` (admin) reports each device's health: `ok`, `silent`
  (no heartbeat for 24 h), `no-exports` (alive, but no vault export for 7 days)
  or `never-seen`. Nothing pushes that out yet; it is only queryable.
- A new GrowthBook phase is started from the Mac, by the app's
  `tool start-capture-phase` over ssh. The server should own that eventually.
