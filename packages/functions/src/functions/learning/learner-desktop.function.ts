import { APIError } from 'better-auth/api'
import { pikkuFunc } from '#pikku/function'
import { z } from 'zod'
import { Empty } from './learning-worker-runtime.function.js'
import {
  ArchiveConversationDocumentsInput, GetPairingEndpointsInput, GetPairingEndpointsOutput, PAIRING_CONTRACT, PairingReport, ArchiveConversationDocumentsOutput, RecordAppHeartbeatInput, RecordAppHeartbeatOutput, RecordCallTranscriptsInput, RecordCallTranscriptsOutput,
  RecordCallsInput, RecordCallsOutput,
  RecordHabitEventsInput, RecordHabitEventsOutput, ExchangeDeviceSessionInput, ExchangeDeviceSessionOutput, ConfirmDeviceKeyInput, ConfirmDeviceKeyOutput, DecidePairingInput, DecidePairingOutput, SpeakingCoachDesign, TestClientId,
} from '@learner/contract'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { writeDesktopTranscript } from '@learner/core/lib/learning/learner-desktop-transcripts.js'
import { callRecord, desktopSpeech, ingestSpeech, type CallRecord } from '@learner/core/lib/learning/call-ingest.js'
import { ingestCalls, type CallPipelineDeps } from '@learner/core/lib/learning/call-pipeline.js'
import { ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError, UnprocessableContentError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import { deviceClientId, deviceEmail } from '../../auth.js'
import { asApprover, mintMachineKey } from '../../devices.js'
import { apiUrls, endpointsVersion, pairingState } from '../../pairing.js'
import { SERVER_VERSION } from '../../version.js'
import { parseInput } from '../../lib/parse-input.js'

/**
 * learner-desktop's upload surface (docs/learner-desktop-api.md). Callers hold a
 * device key (scope `device`), and that key's device user fixes the clientId: a
 * device can only write as itself.
 */
export function assertDeviceClient(session: Session, clientId: string): void {
  const bound = deviceClientId(session)
  if (bound !== clientId) throw new ForbiddenError(`this key belongs to ${bound ? `device ${bound}` : 'a non-device user'}, not ${clientId}`)
}

/** Count what a device delivered, so the status view can show it without reading `habits`. */
export async function noteDeviceUpload(clientId: string, userId: string, column: 'habit_events_received' | 'calls_received' | 'documents_received', n: number): Promise<void> {
  await metaDbQuery(
    `INSERT INTO learner_desktop_devices (client_id, user_id, app_version, capture_state, outbox_depth, ${column}, last_upload_at, last_heartbeat_at)
     VALUES ($1, $2, 'unknown', 'unknown', 0, $3, now(), '-infinity')
     ON CONFLICT (client_id) DO UPDATE SET ${column} = learner_desktop_devices.${column} + $3, last_upload_at = now()`,
    [clientId, userId, n],
  )
}

export const recordHabitEvents = pikkuFunc({
  title: 'Store a batch of learner-desktop habit events (idempotent on eventId)', expose: true, scopes: ['device'],
  input: RecordHabitEventsInput, output: RecordHabitEventsOutput,
  func: async ({ learnerDesktopHabits, logger }, raw, { session }) => {
    const { clientId, events } = parseInput(RecordHabitEventsInput, raw)
    assertDeviceClient(session, clientId)
    const result = await learnerDesktopHabits().recordHabitEvents(clientId, events)
    if (result.accepted) await noteDeviceUpload(clientId, session.userId, 'habit_events_received', result.accepted)
    logger.info({ event: 'desktop-habit-events', clientId, ...result })
    return result
  },
})

type CallServices = { learnerDesktopHabits: () => CallPipelineDeps['habits']; config: { transcriptUploadRoot: string } }
const pipeline = ({ learnerDesktopHabits, config }: CallServices): CallPipelineDeps => ({ habits: learnerDesktopHabits(), uploadRoot: config.transcriptUploadRoot })

/** Every call, from either RPC, goes through the one pipeline (call-pipeline.ts): the server attributes the learner's lines. */
async function storeCalls(services: CallServices, session: Session, clientId: string, records: CallRecord[]) {
  const result = await ingestCalls(pipeline(services), clientId, records)
  if (result.accepted) await noteDeviceUpload(clientId, session.userId, 'calls_received', result.accepted)
  return result
}

export const recordCallTranscripts = pikkuFunc({
  title: 'Store learner-desktop call transcripts (upsert on sessionId; the server attributes the learner\'s lines)', expose: true, scopes: ['device'],
  input: RecordCallTranscriptsInput, output: RecordCallTranscriptsOutput,
  func: async ({ learnerDesktopHabits, config, logger }, raw, { session }) => {
    const { clientId, calls } = parseInput(RecordCallTranscriptsInput, raw)
    assertDeviceClient(session, clientId)
    const records = calls.map((c) => callRecord(typeof c.metadata.source === 'string' ? c.metadata.source : 'desktop', desktopSpeech(c), c.callId))
    const { accepted, updated, unchanged, ...rest } = await storeCalls({ learnerDesktopHabits, config }, session, clientId, records)
    logger.info({ event: 'desktop-call-transcripts', clientId, accepted, updated, unchanged, ...rest })
    return { accepted, updated, unchanged }
  },
})

export const recordCalls = pikkuFunc({
  title: 'Store meeting transcripts from any provider and grade the learner\'s speech (upsert on the provider session)', expose: true, scopes: ['device'],
  input: RecordCallsInput, output: RecordCallsOutput,
  func: async ({ learnerDesktopHabits, config, logger }, raw, { session }) => {
    const { clientId, calls } = parseInput(RecordCallsInput, raw)
    assertDeviceClient(session, clientId)
    const { spooled, ...result } = await storeCalls({ learnerDesktopHabits, config }, session, clientId, calls.map((item) => { const { source, speech } = ingestSpeech(item); return callRecord(source, speech) }))
    logger.info({ event: 'call-transcripts-ingested', clientId, ...result, spooled })
    return result
  },
})

export const archiveConversationDocuments = pikkuFunc({
  title: 'Spool learner-desktop chat exports as transcripts for mastery scoring', expose: true, scopes: ['device'],
  input: ArchiveConversationDocumentsInput, output: ArchiveConversationDocumentsOutput,
  func: async ({ config, logger }, raw, { session }) => {
    const { clientId, documents } = parseInput(ArchiveConversationDocumentsInput, raw)
    assertDeviceClient(session, clientId)
    let accepted = 0, updated = 0, unchanged = 0
    for (const doc of documents) {
      const turns = doc.messages.map((m) => ({ role: m.role, text: m.text, at: m.at ?? doc.occurredAt }))
      const { status } = await writeDesktopTranscript(config.transcriptUploadRoot, clientId, 'chat', doc.documentId, turns)
      if (status === 'created') accepted++
      else if (status === 'unchanged') unchanged++
      else updated++
    }
    if (accepted) await noteDeviceUpload(clientId, session.userId, 'documents_received', accepted)
    logger.info({ event: 'desktop-conversation-documents', clientId, accepted, updated, unchanged })
    return { accepted, updated, unchanged }
  },
})

export const recordAppHeartbeat = pikkuFunc({
  title: 'Record a learner-desktop heartbeat', expose: true, scopes: ['device:test'],
  input: RecordAppHeartbeatInput, output: RecordAppHeartbeatOutput,
  func: async ({ config }, raw, { session }) => {
    const h = parseInput(RecordAppHeartbeatInput, raw)
    assertDeviceClient(session, h.clientId)
    // A heartbeat without a pairing report keeps the last one (older clients send none).
    await metaDbQuery(
      `INSERT INTO learner_desktop_devices (client_id, user_id, app_version, screenpipe_version, capture_state, outbox_depth, last_sent_at, last_vault_export_at, detail, last_heartbeat_at, pairing, pairing_reported_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, now(), $10::text::jsonb, CASE WHEN $10::text::jsonb IS NULL THEN NULL ELSE now() END)
       ON CONFLICT (client_id) DO UPDATE SET user_id = $2, app_version = $3, screenpipe_version = $4, capture_state = $5, outbox_depth = $6,
         last_sent_at = $7, last_vault_export_at = $8, detail = $9::text::jsonb, last_heartbeat_at = now(),
         pairing = COALESCE($10::text::jsonb, learner_desktop_devices.pairing),
         pairing_reported_at = CASE WHEN $10::text::jsonb IS NULL THEN learner_desktop_devices.pairing_reported_at ELSE now() END`,
      [h.clientId, session.userId, h.appVersion, h.screenpipeVersion ?? null, h.captureState, h.outboxDepth, h.lastSentAt ?? null,
        h.lastVaultExportAt ?? null, JSON.stringify(h.detail), h.pairing ? JSON.stringify(h.pairing) : null],
    )
    return { serverTime: new Date().toISOString(), endpointsVersion: endpointsVersion(config.endpoints) }
  },
})

export const getPairingEndpoints = pikkuFunc({
  title: 'Every URL this server advertises to a learner-desktop device, and how it sees that device', expose: true, readonly: true, scopes: ['device:test'],
  input: GetPairingEndpointsInput, output: GetPairingEndpointsOutput,
  func: async ({ config }, { clientId }, { session }) => {
    assertDeviceClient(session, clientId)
    const endpoints = config.endpoints
    const row = (await metaDbQuery<{ pairing: unknown; pairing_reported_at: Date | null }>(
      `SELECT pairing, pairing_reported_at FROM learner_desktop_devices WHERE client_id = $1`, [clientId])).rows[0]
    // A stored report that no longer parses (an older shape) counts as none.
    const report = row?.pairing ? PairingReport.safeParse(row.pairing).data ?? null : null
    return {
      topology: endpoints.topology, contract: PAIRING_CONTRACT, serverVersion: SERVER_VERSION, endpointsVersion: endpointsVersion(endpoints),
      api: apiUrls(endpoints), web: endpoints.web, growthbook: endpoints.growthbook,
      uploader: { required: endpoints.topology === 'remote' },
      device: { pairingState: pairingState(endpoints, report), lastPairing: report, lastPairingAt: report ? row?.pairing_reported_at?.toISOString() ?? null : null },
    }
  },
})

export const LearnerDesktopStatus = z.object({
  devices: z.array(z.object({
    clientId: z.string(), appVersion: z.string(), captureState: z.string(), outboxDepth: z.number(),
    lastHeartbeatAt: z.string().nullable(), lastUploadAt: z.string().nullable(), lastVaultExportAt: z.string().nullable(),
    habitEventsReceived: z.number(), callsReceived: z.number(), documentsReceived: z.number(),
    /** The device's enabled API keys: 1 once paired; 2 or more means a key to revoke (pair again). */
    liveKeys: z.number(),
    /** `silent`: no heartbeat for 24 h. `no-exports`: alive, but no vault export for 7 days. */
    health: z.enum(['ok', 'silent', 'no-exports', 'never-seen']),
  })),
})

export const getLearnerDesktopStatus = pikkuFunc({
  title: 'learner-desktop devices: last heartbeat, uploads received, and whether each is silent', expose: true, readonly: true, scopes: ['admin'],
  input: Empty, output: LearnerDesktopStatus,
  func: async () => {
    const rows = await metaDbQuery<Record<string, any>>(
      `SELECT client_id, app_version, capture_state, outbox_depth, habit_events_received, calls_received, documents_received,
              nullif(last_heartbeat_at, '-infinity') AS last_heartbeat_at, last_upload_at, last_vault_export_at,
              (SELECT count(*)::int FROM apikey k WHERE k.reference_id = d.user_id AND k.enabled) AS live_keys
         FROM learner_desktop_devices d WHERE NOT learner_test_user(user_id) ORDER BY client_id`, [])
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)
    const day = 86_400_000
    return {
      devices: rows.rows.map((r) => ({
        clientId: r.client_id, appVersion: r.app_version, captureState: r.capture_state, outboxDepth: r.outbox_depth,
        lastHeartbeatAt: iso(r.last_heartbeat_at), lastUploadAt: iso(r.last_upload_at), lastVaultExportAt: iso(r.last_vault_export_at),
        habitEventsReceived: r.habit_events_received, callsReceived: r.calls_received, documentsReceived: r.documents_received, liveKeys: r.live_keys,
        health: !r.last_heartbeat_at ? 'never-seen' as const
          : Date.now() - +new Date(r.last_heartbeat_at) > day ? 'silent' as const
          : !r.last_vault_export_at || Date.now() - +new Date(r.last_vault_export_at) > 7 * day ? 'no-exports' as const : 'ok' as const,
      })),
    }
  },
})

/**
 * Pairing, the approver's step (docs/specs/server-desktop-pairing.md): what the web app's approve page calls. An RPC,
 * not Better Auth's own /device endpoints, because behind the shipped gate (deploy/nginx/learner.conf) the page's
 * credential is an admin's API key, which those endpoints do not accept. The caller's owner decides either way.
 */
export const decidePairing = pikkuFunc({
  title: 'Look up, approve or deny a desktop\'s pairing code',
  description: 'Admin only, by session or API key, and never a CI test device\'s code (createTestDevice). Looking a code up claims it for the caller.',
  expose: true, scopes: ['admin'],
  input: DecidePairingInput, output: DecidePairingOutput,
  func: async ({ logger, auth }, { userCode, action }, { session }) => {
    const authApi = await auth()
    try {
      return await asApprover<z.output<typeof DecidePairingOutput>>(authApi, session.userId, async (headers) => {
        const code = DecidePairingOutput.parse(await authApi.api.deviceVerify({ query: { user_code: userCode }, headers }))
        if (action === 'look-up') return code
        await (action === 'approve' ? authApi.api.deviceApprove : authApi.api.deviceDeny)({ body: { userCode }, headers })
        logger.info({ event: 'pairing-decided', action, clientId: code.client_id, by: session.userId })
        return { ...code, status: action === 'approve' ? 'approved' as const : 'denied' as const }
      })
    } catch (error) {
      // An unknown, expired or already decided code: the plugin's own words, and not the 401 its errors map to elsewhere.
      if (error instanceof APIError && error.statusCode < 500) throw new UnprocessableContentError(String(error.body?.error_description ?? error.body?.message ?? 'The code was refused'))
      throw error
    }
  },
})

/**
 * Pairing, last step (docs/specs/server-desktop-pairing.md): the pairing session Better Auth's device token endpoint
 * issued after an admin (or, for a test device, the CI minter) approved the code, exchanged for the device's own
 * long-lived API key. Restart-proof without a workflow, because every effect is in this database and re-runnable:
 * the key is minted first, then ONE transaction revokes every other key of the device (an earlier pairing's, or one a
 * killed attempt minted). It holds the device's user row, so the revokes of one device run one at a time, whichever
 * pairing session each came by: a call that finds its own key already revoked, or a key minted since it began (which
 * another call may have returned already), revokes nothing but its own key and answers 503, which the desktop retries. A call that finds its session confirmed (gone) deletes its own key. So a kill at any
 * point, once retried, or two calls at once, end with one live key.
 */
/** The pairing session's client id must be the one asked for: a session approved for one device never acts for another. */
const pairedFor = (session: Session, clientId: string) => {
  if (session.pairing?.clientId !== clientId) throw new ForbiddenError(`this pairing session was approved for ${session.pairing?.clientId ?? 'no device'}, not ${clientId}`)
  return session.pairing.sessionId
}

export const exchangeDeviceSession = pikkuFunc({
  title: 'Exchange an approved pairing session for the device\'s API key, revoking every other key of the device',
  description: 'Pairing session (Bearer) only, for its own client id. Repeatable until confirmDeviceKey: each call leaves exactly one live key, the one it returns. The key is returned once and never logged.',
  expose: true, scopes: ['pairing'],
  input: ExchangeDeviceSessionInput, output: ExchangeDeviceSessionOutput,
  func: async ({ kysely, logger, auth }, raw, { session }) => {
    const { clientId } = parseInput(ExchangeDeviceSessionInput, raw)
    const sessionId = pairedFor(session, clientId)
    const test = TestClientId.safeParse(clientId).success
    if (test && !await kysely.selectFrom('learnerTestDevices').select('clientId').where('clientId', '=', clientId)
      .where('revokedAt', 'is', null).where('expiresAt', '>', new Date()).executeTakeFirst()) throw new NotFoundError(`${clientId} is not a live test device`)
    // A test device's user exists from its approval (createTestDevice); never recreate one a sweep purged.
    const before = (await kysely.selectFrom('apikey').innerJoin('user', 'user.id', 'apikey.referenceId').select('apikey.id').where('user.email', '=', deviceEmail(clientId)).execute()).map((k) => k.id)
    const { key, keyId, userId } = await mintMachineKey(kysely, await auth(), deviceEmail(clientId), `device:${clientId}`, !test)
    const revoked = await kysely.transaction().execute(async (trx) => {
      await trx.selectFrom('user').select('id').where('id', '=', userId).forUpdate().executeTakeFirst()
      if (!await trx.selectFrom('apikey').select('id').where('id', '=', keyId).executeTakeFirst()) throw new ServiceUnavailableError('Another exchange for this device finished first: try again')
      // On the pairing session's row lock: a confirm that signed it out first wins, and this key is dropped.
      const live = await trx.selectFrom('session').select('id').where('id', '=', sessionId).forUpdate().executeTakeFirst()
      // A key minted since this call began belongs to an overlapping call, which may already have returned it: never revoke that one.
      const newer = live && await trx.selectFrom('apikey').select('id').where('referenceId', '=', userId).where('id', 'not in', [...before, keyId]).executeTakeFirst()
      if (newer) { await trx.deleteFrom('apikey').where('id', '=', keyId).execute(); return 'overlapped' as const }
      const doomed = trx.deleteFrom('apikey').where('referenceId', '=', userId)
      return live ? Number((await doomed.where('id', '!=', keyId).executeTakeFirst()).numDeletedRows) : (await doomed.where('id', '=', keyId).execute(), null)
    })
    if (revoked === 'overlapped') throw new ServiceUnavailableError('Another exchange for this device overlapped: try again')
    if (revoked === null) throw new UnauthorizedError('This pairing was already confirmed: pair again')
    logger.info({ event: 'device-paired', clientId, keyId, otherKeysRevoked: revoked })
    return { clientId, apiKey: key }
  },
})

export const confirmDeviceKey = pikkuFunc({
  title: 'The device stored its key: sign the pairing session out',
  description: 'Pairing session (Bearer) only, for its own client id. After it, no exchange can replace the key.',
  expose: true, scopes: ['pairing'],
  input: ConfirmDeviceKeyInput, output: ConfirmDeviceKeyOutput,
  func: async ({ kysely, logger }, raw, { session }) => {
    const { clientId } = parseInput(ConfirmDeviceKeyInput, raw)
    await kysely.deleteFrom('session').where('id', '=', pairedFor(session, clientId)).execute()
    logger.info({ event: 'device-key-confirmed', clientId })
    return { clientId }
  },
})

/** The experiment the desktop's Speaking Coach assigns arms for (docs/specs/server-desktop-pairing.md, round 2). */
export const SPEAKING_COACH_EXPERIMENT = 'exp_speech_coach_settings_v1'
const DESIGN_TTL_MS = 5 * 60_000
const GROWTHBOOK_TIMEOUT_MS = 5000
const FAILURE_TTL_MS = 60_000
/** A read cache (not work): one GrowthBook read per 5 min, and a failure is answered from it for 60 s, so an outage costs one wait. */
let design: { source: string; at: number; value?: z.infer<typeof SpeakingCoachDesign>; error?: Error } | undefined

export const getSpeakingCoachDesign = pikkuFunc({
  title: 'The deployed Speaking Coach design (variations, metrics, variables) from GrowthBook, read-only',
  description: 'Reads with a read-only GrowthBook key (services.growthbookRead); 5 s timeout per call, cached 5 min (a failure 60 s), 503 with the reason when GrowthBook is unconfigured or down.',
  expose: true, readonly: true, scopes: ['device:test'],
  input: Empty, output: SpeakingCoachDesign,
  func: async ({ growthbookRead: { url, key } }) => {
    const source = `${url} ${key}`
    if (design?.source === source && Date.now() - design.at < (design.error ? FAILURE_TTL_MS : DESIGN_TTL_MS)) {
      if (design.error) throw design.error
      return design.value!
    }
    try {
      design = { source, at: Date.now(), value: await readDesign(url, key) }
      return design.value!
    } catch (error) {
      design = { source, at: Date.now(), error: error as Error }
      throw error
    }
  },
})

async function readDesign(base: string, key: string | undefined): Promise<z.infer<typeof SpeakingCoachDesign>> {
  if (!key) throw new ServiceUnavailableError('GrowthBook is not configured for reading: no LEARNER_GROWTHBOOK_READ_KEY on the server')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const get = async (path: string): Promise<any> => {
    const response = await fetch(`${base}/api/v1/${path}`, { headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(GROWTHBOOK_TIMEOUT_MS) })
      .catch((error: Error) => { throw new ServiceUnavailableError(`GrowthBook did not answer ${path}: ${error.name === 'TimeoutError' ? `no reply in ${GROWTHBOOK_TIMEOUT_MS / 1000} s` : error.message}`) })
    if (!response.ok) throw new ServiceUnavailableError(`GrowthBook ${path}: HTTP ${response.status}`)
    return response.json()
  }
  const { experiment } = await get(`experiments/${SPEAKING_COACH_EXPERIMENT}`)
  const settings = experiment.settings ?? {}
  const refs = (['goal', 'secondary', 'guardrail'] as const).flatMap((role) =>
    ((settings[{ goal: 'goals', secondary: 'secondaryMetrics', guardrail: 'guardrails' }[role]] ?? []) as Array<{ metricId: string }>).map((m) => ({ id: m.metricId, role })))
  const metrics = await Promise.all(refs.map(async ({ id, role }) => {
    if (!id.startsWith('fact__')) return { id, role, name: (await get(`metrics/${encodeURIComponent(id)}`)).metric.name as string, tables: [] as string[] }
    const { factMetric } = await get(`fact-metrics/${encodeURIComponent(id)}`)
    return { id, role, name: factMetric.name as string, tables: [factMetric.numerator?.factTableId, factMetric.denominator?.factTableId].filter(Boolean) as string[] }
  }))
  const tables = await Promise.all([...new Set(metrics.flatMap((m) => m.tables))].map((id) => get(`fact-tables/${encodeURIComponent(id)}`)))
  const phase = experiment.phases?.at(-1)
  const value = {
    experimentId: experiment.id, trackingKey: experiment.trackingKey, name: experiment.name, status: experiment.status,
    phase: phase ? { name: phase.name, dateStarted: phase.dateStarted } : null,
    variations: (experiment.variations ?? []).map((v: { key: string; name: string; description?: string }) => ({ key: v.key, name: v.name, description: v.description ?? '' })),
    metrics: metrics.map(({ id, name, role }) => ({ id, name, role })),
    variables: [...new Set(tables.flatMap((t) => (t.factTable.columns ?? []).filter((c: { deleted?: boolean }) => !c.deleted).map((c: { column: string }) => c.column)))] as string[],
  }
  return value
}
