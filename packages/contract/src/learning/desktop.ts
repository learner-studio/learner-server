import { z } from 'zod'

/**
 * Wire shapes for learner-desktop (the macOS app and the Linux Tauri app, `learner-studio/learner-desktop`).
 * Spec: docs/learner-desktop-api.md. Every write is idempotent on a
 * client-generated id, so a client may resend a batch after any failure.
 * The caller's device key fixes `clientId`: a mismatch is refused.
 */
export const DesktopClientId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const IsoInstant = z.string().datetime({ offset: true })
const Seconds = z.number().finite().min(0)

/** One habit_events row. Free-string categories: analysis filters, the writer accepts. */
export const DesktopHabitEvent = z.object({
  eventId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  callApp: z.string().max(100).nullable().optional(),
  callCategory: z.string().max(50).nullable().optional(),
  /** When the turn was spoken (audio clock where available), ISO-8601 with an offset. */
  timestamp: IsoInstant,
  habitType: z.string().min(1).max(50),
  treatmentArm: z.string().min(1).max(50),
  turnDurationSec: Seconds,
  wordsSpoken: z.number().int().min(0).nullable().optional(),
  /** Streak length in SECONDS when the 30 s cue fired; not a timestamp. */
  warningFiredAtSec: Seconds.nullable().optional(),
  /** Streak length in SECONDS when the 60 s stimulus fired; not a timestamp. */
  shockFiredAtSec: Seconds.nullable().optional(),
  latencyToYieldSec: Seconds.nullable().optional(),
  breached30s: z.boolean(),
  breached60s: z.boolean(),
  wasRewarded: z.boolean(),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export const RecordHabitEventsInput = z.object({ clientId: DesktopClientId, events: z.array(DesktopHabitEvent).min(1).max(500) })
export const RecordHabitEventsOutput = z.object({ accepted: z.number().int(), duplicates: z.number().int() })

/** One line of a call as spoken. The device decides which lines are the learner's. */
export const DesktopCallUtterance = z.object({
  speaker: z.string().min(1).max(120),
  text: z.string().min(1).max(200_000),
  /** When the line was spoken: the call's eventTime plus its offset. */
  at: IsoInstant,
  /** True only for the learner's own lines; an unattributed speaker is false. */
  learner: z.boolean(),
})

/** One call_transcripts row; upserted on sessionId (Read.ai's id), adopting callId. */
export const DesktopCallTranscript = z.object({
  callId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  filename: z.string().min(1).max(500),
  meetingTitle: z.string().max(500),
  platform: z.string().max(100).nullable().optional(),
  eventTime: IsoInstant,
  participants: z.array(z.unknown()).default([]),
  benPresent: z.boolean().nullable().optional(),
  benSpoke: z.boolean().nullable().optional(),
  isDemo: z.boolean().default(false),
  callCategory: z.string().max(50).nullable().optional(),
  totalTurns: z.number().int().min(0).nullable().optional(),
  benTurns: z.number().int().min(0).nullable().optional(),
  benTotalSpeechSec: Seconds.nullable().optional(),
  /** Read.ai lines, `(MM:SS) Speaker Name: text` one per line; stored verbatim, not parsed. */
  cleanTranscript: z.string().max(2_000_000),
  /**
   * The call in spoken order. The learner's lines are scored; each is graded
   * with the lines spoken just before it, as a chat reply is with its prompt.
   */
  utterances: z.array(DesktopCallUtterance).min(1).max(20_000),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export const RecordCallTranscriptsInput = z.object({ clientId: DesktopClientId, calls: z.array(DesktopCallTranscript).min(1).max(50) })
export const RecordCallTranscriptsOutput = z.object({ accepted: z.number().int(), updated: z.number().int(), unchanged: z.number().int() })

/** One message of an exported conversation, in order. `user` is the learner. */
export const DesktopConversationMessage = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(500_000),
  /** When the message was sent; the conversation's `occurredAt` when the export does not say. */
  at: IsoInstant.optional(),
})

/**
 * One exported web conversation (ChatGPT / Claude.ai / Gemini), parsed into
 * messages on the device, which owns the export format. Resending a grown
 * conversation is the normal case: unchanged messages are not scored twice.
 */
export const DesktopConversationDocument = z.object({
  /** e.g. `ai-vault:chatgpt:<conversation-id>`; stable across re-exports. */
  documentId: z.string().min(1).max(300).regex(/^[A-Za-z0-9._:-]+$/),
  source: z.enum(['chatgpt', 'claude-ai', 'gemini', 'other']),
  title: z.string().max(500).nullable().optional(),
  occurredAt: IsoInstant,
  messages: z.array(DesktopConversationMessage).min(1).max(5000),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export const ArchiveConversationDocumentsInput = z.object({ clientId: DesktopClientId, documents: z.array(DesktopConversationDocument).min(1).max(50) })
export const ArchiveConversationDocumentsOutput = z.object({ accepted: z.number().int(), updated: z.number().int(), unchanged: z.number().int() })

// ---------------------------------------------------------------------------
// Pairing (docs/specs/server-desktop-pairing.md): which URLs each side uses.

/** `product` and `contract` in GET /api/health: a URL answers as a learner-server before a key is sent to it. */
export const LEARNER_PRODUCT = 'learner-server'
export const PAIRING_CONTRACT = 1

/** An absolute http(s) URL with no credentials, query or fragment; a trailing slash is kept as given. */
export const PairingUrl = z.string().max(2000).refine((value) => {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}, 'expected an absolute http(s) URL without credentials, query or fragment')

/** same-machine: the API is on a loopback address; remote: anything else. Derived, never configured. */
export const PairingTopology = z.enum(['same-machine', 'remote'])

/** What the desktop reports about its side in each heartbeat. `services` are display-only; the server never calls them. */
export const PairingReport = z.object({
  apiUrlInUse: PairingUrl,
  endpointsVersionHeld: z.string().max(100).nullable().optional(),
  hostname: z.string().max(255).optional(),
  services: z.array(z.object({ name: z.string().min(1).max(50), url: PairingUrl })).max(20).default([]),
})

/**
 * ok: the desktop uses the advertised API URL and holds the current endpointsVersion.
 * stale: right URL, older version (it refetches). mismatch: it uses a URL the server
 * does not advertise. unknown: no pairing report yet.
 */
export const PairingState = z.enum(['ok', 'stale', 'mismatch', 'unknown'])

export const GetPairingEndpointsInput = z.object({ clientId: DesktopClientId })
export const GetPairingEndpointsOutput = z.object({
  topology: PairingTopology,
  contract: z.number().int(),
  serverVersion: z.string(),
  /** Hash of every advertised URL; the heartbeat echoes it so a change is seen within one beat. */
  endpointsVersion: z.string(),
  api: z.object({ base: PairingUrl, rpcBase: PairingUrl, health: PairingUrl }),
  /** Null: this install publishes no web UI to this client. Otherwise it ends in `/`, so an app route resolves relative to it (`osmosis?conceptId=…`). */
  web: PairingUrl.nullable(),
  /** Null: this install publishes no GrowthBook. `app` is GrowthBook's APP_ORIGIN, `api` its API_HOST. */
  growthbook: z.object({ app: PairingUrl, api: PairingUrl }).nullable(),
  /** remote: the server cannot read this machine's CLI sessions, so the desktop runs learner-upload. */
  uploader: z.object({ required: z.boolean() }),
  device: z.object({ pairingState: PairingState, lastPairing: PairingReport.nullable(), lastPairingAt: z.string().nullable() }),
})

export const RecordAppHeartbeatInput = z.object({
  clientId: DesktopClientId,
  appVersion: z.string().max(100),
  screenpipeVersion: z.string().max(100).nullable().optional(),
  captureState: z.enum(['recording', 'paused', 'stopped', 'error']),
  outboxDepth: z.number().int().min(0),
  lastSentAt: IsoInstant.nullable().optional(),
  lastVaultExportAt: IsoInstant.nullable().optional(),
  detail: z.record(z.string(), z.unknown()).default({}),
  pairing: PairingReport,
})
export const RecordAppHeartbeatOutput = z.object({ serverTime: z.string(), endpointsVersion: z.string() })

// ---------------------------------------------------------------------------
// Pairing: Better Auth's device authorization (RFC 8628), docs/specs/server-desktop-pairing.md.
//
//   1. The desktop checks GET /api/health: `product` is LEARNER_PRODUCT, `contract` is PAIRING_CONTRACT.
//   2. POST DEVICE_AUTH.code (no credential, JSON DeviceCodeRequest) -> DeviceCodeResponse. It shows `user_code`
//      and `verification_uri_complete` (the web app's approve page; it may be absent from this server's view).
//   3. An admin, signed in to the web app, approves or denies (Better Auth GET /api/auth/device?user_code=…,
//      then POST /api/auth/device/approve|deny). A CI test device is approved by the CI minter (createTestDevice).
//   4. The desktop polls POST DEVICE_AUTH.token (no credential, DeviceTokenRequest) no faster than `interval`
//      seconds: 400 DeviceTokenError `authorization_pending` (keep polling), `slow_down` (add 5 s), `access_denied`
//      (denied: stop), `expired_token` (expired: stop), anything else (stop). 200 DeviceTokenResponse: a pairing
//      session (10 minutes from approval at most). Store `access_token` before using it, so a restart can finish.
//   5. POST /rpc/exchangeDeviceSession with `Authorization: Bearer <access_token>`, body `{ data: { clientId } }`
//      -> the device's long-lived API key; the device's earlier keys are revoked. Repeatable until step 6: a repeat
//      (the reply was lost, or the app died before storing the key) revokes the key the last call returned and
//      mints a new one, so the device always has exactly one live key and never needs a second approval.
//   6. Store the key, then POST /rpc/confirmDeviceKey (same Bearer, `{ data: { clientId } }`): the pairing session
//      is signed out. A 401 there means it already was (a restart after confirming): the stored key stands.
//      Every later call is `x-api-key`. A pairing session never confirmed ends at its expiry.

export const DEVICE_AUTH = { code: '/api/auth/device/code', token: '/api/auth/device/token' } as const
export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/** The desktop's own id: it chooses it (a real device: e.g. its host name; a CI test device: TestClientId). */
export const DeviceCodeRequest = z.object({ client_id: DesktopClientId })
export const DeviceCodeResponse = z.object({
  device_code: z.string().min(1),
  /** What the person types or sees on the approve page; shown by the desktop. */
  user_code: z.string().min(1),
  verification_uri: z.string(),
  verification_uri_complete: z.string(),
  /** Seconds until the code expires. */
  expires_in: z.number().int(),
  /** Minimum seconds between token polls. */
  interval: z.number().int(),
})
export const DeviceTokenRequest = z.object({ grant_type: z.literal(DEVICE_GRANT_TYPE), device_code: z.string().min(1), client_id: DesktopClientId })
export const DeviceTokenResponse = z.object({ access_token: z.string().min(1), token_type: z.literal('Bearer'), expires_in: z.number(), scope: z.string() })
export const DeviceTokenError = z.object({
  error: z.enum(['authorization_pending', 'slow_down', 'expired_token', 'access_denied', 'invalid_request', 'invalid_client', 'invalid_grant', 'server_error']),
  error_description: z.string().optional(),
})
/** Better Auth's GET /api/auth/device?user_code=…, as the approve page reads it (client_id only for the admin who claimed it). */
export const DeviceVerification = z.object({ user_code: z.string(), status: z.enum(['pending', 'approved', 'denied']), client_id: z.string().optional() })

/** Callable only with a pairing session (Bearer), and only for the client id that session was approved for. */
export const ExchangeDeviceSessionInput = z.object({ clientId: DesktopClientId })
/** The device's long-lived API key (`x-api-key` from now on). It is a password: store it, never log it. */
export const ExchangeDeviceSessionOutput = z.object({ clientId: DesktopClientId, apiKey: z.string().min(16) })
/** After the key is stored: ends the pairing session, so no later exchange can replace the key. */
export const ConfirmDeviceKeyInput = ExchangeDeviceSessionInput
export const ConfirmDeviceKeyOutput = z.object({ clientId: DesktopClientId })

// ---------------------------------------------------------------------------
// The web UI inside the app (docs/specs/server-desktop-pairing.md, "The web UI inside the app").

/** A real device's key only (`x-api-key`, scope `device`), and only for itself. */
export const CreateWebSessionInput = z.object({ clientId: DesktopClientId })
/**
 * A short web session as the device's owner. The app puts the cookie in its web view's jar for the advertised `web` origin
 * (HttpOnly, SameSite=Lax, Path=/, Secure on https, no expiry) and asks for a new one before `expiresAt`. `value` is as it
 * goes on the wire. It is a credential: never in a URL, a page, a file or a log.
 */
export const CreateWebSessionOutput = z.object({ cookie: z.object({ name: z.string().min(1), value: z.string().min(1) }), expiresAt: IsoInstant })

// ---------------------------------------------------------------------------
// CI test devices (docs/specs/server-desktop-pairing.md, "CI test devices").

/** A CI run's id, e.g. GitHub's `<run_id>-<attempt>`. */
export const TestRunId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
/** `ci-<runId>-<8 hex>`: the id a test device requests its device code with. `ci-` is reserved for test devices. */
export const TestClientId = z.string().max(63).regex(/^ci-[a-z0-9-]+-[0-9a-f]{8}$/)
/**
 * The CI minter approves a test device's pending code: the device requested it with a TestClientId, and this makes
 * that id a live test device for `ttlMinutes`. The device then polls and exchanges as any other.
 */
export const CreateTestDeviceInput = z.object({ userCode: z.string().min(1).max(64), ttlMinutes: z.number().int().min(1).max(120).default(60) })
export const CreateTestDeviceOutput = z.object({ clientId: TestClientId, expiresAt: z.string() })
export const RevokeTestDeviceInput = z.object({ clientId: TestClientId })
/** False: nothing live by that id was a test device (unknown, already revoked, or a real device: the same answer). */
export const RevokeTestDeviceOutput = z.object({ revoked: z.boolean() })
/** One 50 % -> 65 % gain the feed announces. A second kind would be an added optional `kind` field, not a new RPC. */
export const SeedMasteryGainInput = z.object({
  clientId: TestClientId,
  /** An existing concept the device has no reading of; default: the first such concept. Never creates one. */
  conceptId: z.string().min(1).max(200).optional(),
})
export const SeedMasteryGainOutput = z.object({ clientId: TestClientId, conceptId: z.string(), runId: z.string(), completedAt: z.string() })

/** The deployed Speaking Coach experiment as GrowthBook holds it: design only, no results. */
export const SpeakingCoachDesign = z.object({
  experimentId: z.string(),
  trackingKey: z.string(),
  name: z.string(),
  status: z.string(),
  /** The current (last) phase. */
  phase: z.object({ name: z.string(), dateStarted: z.string() }).nullable(),
  variations: z.array(z.object({ key: z.string(), name: z.string(), description: z.string() })),
  metrics: z.array(z.object({ id: z.string(), name: z.string(), role: z.enum(['goal', 'secondary', 'guardrail']) })),
  /** Columns of the metrics' fact tables: the settings and outcomes the design analyses. */
  variables: z.array(z.string()),
})
