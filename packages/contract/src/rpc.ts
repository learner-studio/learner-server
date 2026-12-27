import { z } from 'zod'
import { LearningHookContextInput, LearningHookContextOutput } from './learning/learning-hook-context.js'
import { LearningFeedbackBeginPacket } from './learning/learning-live-hook.js'
import { LearningHookHealth, RecordLearningHookHealthInput, RecordLearningHookHealthOutput } from './learning/learning-hook-health.js'
import { LearningIndexStatus } from './learning/learning-index-status.js'
import { ReactiveGradingHealth } from './learning/learning-grading-health.js'
import { GetTranscriptUploadStateInput, GetTranscriptUploadStateOutput, UploadTranscriptInput, UploadTranscriptOutput } from './learning/transcript-upload.js'
import * as Admin from './learning/learning-admin.js'
import * as Desktop from './learning/desktop.js'
import * as CallIngest from './learning/call-ingest.js'
import * as ReadAiWebhook from './learning/readai-webhook.js'
import * as Mastery from './learning/mastery.js'
import { LearningPolicyConfig, LearningPolicyUpdate } from './learning/learning-policy.js'

/**
 * The wire contract between the Learner server and its two clients (the CLI
 * hook and the web app). Each entry is one `POST /rpc/<name>` with body
 * `{ data: input }` returning `output` as JSON.
 *
 * Inputs here describe the wire shape. The server keeps stricter validation of
 * its own (concept IDs against the live catalog, evidence quotes against the
 * stored message), so a client that passes these schemas can still be refused.
 */
const CatalogEntry = z.object({ id: z.string(), title: z.string() })
const ConceptMatch = z.object({
  conceptId: z.string(), quote: z.string(),
  relationship: z.enum(['mention', 'task_context', 'learner_evidence', 'misconception']),
  outcome: z.enum(['demonstrated', 'partial', 'unclear', 'not_assessed']),
  reason: z.string(), remainingGap: z.string().optional(),
})
const PromptRevision = z.literal('task-teaching-v3')
const OutcomeVersion = z.literal('v1.4')

export const BeginLearningFeedbackTurnWire = z.object({
  sessionId: z.string(), turnId: z.string().uuid(), message: z.string(), foundationFirst: z.boolean().optional(), catalogVersion: z.string().optional(),
})
export const CompleteAgyLearningTurnInput = z.object({
  sessionId: z.string().uuid(), turnId: z.string().uuid(), promptStep: z.number().int().nonnegative(), finalStep: z.number().int().nonnegative(),
  promptSha256: z.string().regex(/^[0-9a-f]{64}$/), finalSha256: z.string().regex(/^[0-9a-f]{64}$/),
}).refine(value => value.finalStep > value.promptStep)
export const CompleteAgyLearningTurnOutput = z.object({ recorded: z.boolean() })
export const SubmitLearningTurnFeedbackWire = z.object({
  sessionId: z.string(), turnId: z.string().uuid(), catalogVersion: z.string(), matches: z.array(ConceptMatch), taughtConceptIds: z.array(z.string()).optional(),
  uncatalogued: z.array(z.object({ label: z.string(), quote: z.string() })).optional(),
})
export const SubmitLearningTurnFeedbackResult = z.object({ status: z.literal('provisional'), replayed: z.boolean(), guidance: LearningHookContextOutput })
export const LearningFeedbackTraceWire = z.object({
  sessionId: z.string(), turnId: z.string().uuid(), phase: z.enum(['injection', 'submission']), promptRevision: PromptRevision,
  outcomeVersion: OutcomeVersion, catalogVersion: z.string(), promptHash: z.string(), injectedPrompt: z.string(), message: z.string(),
  feedback: z.unknown().optional(), guidance: z.unknown().optional(),
})
export const LearningFeedbackCatalog = z.object({ catalogVersion: z.string(), catalog: z.array(CatalogEntry) })

const rpc = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, client: 'hook' | 'web' | 'both' | 'remote' | 'desktop') => ({ input, output, client })

export const RPC = {
  getLearningFeedbackCatalog: rpc(z.object({}), LearningFeedbackCatalog, 'both'),
  getLearningHookContext: rpc(LearningHookContextInput, LearningHookContextOutput, 'hook'),
  beginLearningFeedbackTurn: rpc(BeginLearningFeedbackTurnWire, LearningFeedbackBeginPacket, 'hook'),
  completeAgyLearningTurn: rpc(CompleteAgyLearningTurnInput, CompleteAgyLearningTurnOutput, 'hook'),
  submitLearningTurnFeedback: rpc(SubmitLearningTurnFeedbackWire, SubmitLearningTurnFeedbackResult, 'hook'),
  recordLearningFeedbackTrace: rpc(LearningFeedbackTraceWire, z.object({ traceId: z.string().uuid(), state: z.string() }), 'hook'),
  recordLearningHookHealth: rpc(RecordLearningHookHealthInput, RecordLearningHookHealthOutput, 'hook'),
  notifyLearningTranscriptChanged: rpc(
    z.object({ sessionId: z.string().uuid(), invocationId: z.string().uuid() }),
    z.object({ runId: z.string().uuid().nullable(), coalesced: z.boolean().optional(), pending: z.boolean().optional() }), 'hook'),
  getLearningHookHealth: rpc(z.object({ windowMinutes: z.number().int().optional() }), LearningHookHealth, 'web'),
  getLearningIndexStatus: rpc(z.object({}), LearningIndexStatus, 'web'),
  getLearningGradingHealth: rpc(z.object({}), ReactiveGradingHealth, 'web'),
  startLearningIndex: rpc(z.object({}).passthrough(), z.object({ runId: z.string().uuid() }), 'web'),
  /** Evidence drill-down in the concept view: find a citation's indexed chunk by its quote, then read it with two neighbours either side. */
  searchLearningIndex: rpc(Admin.SearchLearningIndexInput, Admin.LearningIndexHits, 'web'),
  hydrateLearningIndexSource: rpc(Admin.HydrateLearningIndexSourceInput, Admin.LearningIndexSource, 'web'),
  // The Learning admin pages: graph, curriculum builder, history, playground.
  getLearningGraph: rpc(Admin.GetLearningGraphInput, Admin.LearningGraph, 'web'),
  getConversationHistory: rpc(Admin.GetConversationHistoryInput, Admin.ConversationHistory, 'web'),
  getLearningReactiveConsolidation: rpc(z.object({}), Admin.ReactiveStatus, 'web'),
  listModelCatalog: rpc(z.object({}), Admin.ModelCatalog, 'web'),
  getLearningExtractorConfig: rpc(z.object({}), Admin.ExtractorConfig, 'web'),
  saveLearningExtractorConfigFunction: rpc(Admin.ExtractorSelection, Admin.ExtractorConfig, 'web'),
  getLearningPolicy: rpc(z.object({}), LearningPolicyConfig, 'web'),
  saveLearningPolicyFunction: rpc(LearningPolicyUpdate, LearningPolicyConfig, 'web'),
  /** Who the learner is on calls, and the calls whose learner lines need a person's choice. */
  getCallIdentity: rpc(z.object({}), CallIngest.CallIdentityConfig, 'web'),
  saveCallIdentity: rpc(CallIngest.CallIdentity, CallIngest.SaveCallIdentityOutput, 'web'),
  listCallsNeedingAttribution: rpc(z.object({}), CallIngest.ListCallsNeedingAttributionOutput, 'web'),
  claimCallSpeakers: rpc(CallIngest.ClaimCallSpeakersInput, CallIngest.ClaimCallSpeakersOutput, 'web'),
  /** Settings > Integrations > Read AI webhook: the token's state and the last delivery. */
  getReadAiWebhook: rpc(z.object({}), ReadAiWebhook.ReadAiWebhookStatus, 'web'),
  saveReadAiWebhook: rpc(ReadAiWebhook.SaveReadAiWebhookInput, ReadAiWebhook.ReadAiWebhookStatus, 'web'),
  clearReadAiWebhook: rpc(z.object({}), ReadAiWebhook.ReadAiWebhookStatus, 'web'),
  /** Pairing: an admin approves a desktop (docs/specs/server-desktop-pairing.md). */
  decidePairing: rpc(Admin.DecidePairingInput, Admin.DecidePairingOutput, 'web'),
  getLearningVectorExperiment: rpc(z.object({ runId: z.string().uuid().optional() }), z.looseObject({ experiment: Admin.VectorExperiment.nullable() }), 'web'),
  startLearningVectorExperiment: rpc(Admin.StartVectorExperiment, Admin.RunId, 'web'),
  getLearningConceptAssessment: rpc(z.object({ conceptId: z.string().min(1) }), Admin.LearningConceptAssessment, 'web'),
  startLearningConceptAssessment: rpc(z.object({ conceptId: z.string().min(1), requestId: z.string().uuid() }), z.looseObject({ runId: z.string(), started: z.literal(true) }), 'web'),
  getLearningAssessmentRun: rpc(Admin.RunId, Admin.LearningAssessmentRun, 'web'),
  listCurriculumGenerationRuns: rpc(z.object({}), z.looseObject({ runs: z.array(Admin.CurriculumRun) }), 'web'),
  listLearningTopicCandidates: rpc(z.object({}), Admin.TopicCandidates, 'web'),
  startCurriculumGeneration: rpc(z.object({ objective: z.string().min(8).max(500) }), Admin.CurriculumRunDecision, 'web'),
  approveCurriculumOutline: rpc(z.object({ runId: z.string().min(1) }), Admin.CurriculumRunDecision, 'web'),
  rejectCurriculumOutline: rpc(z.object({ runId: z.string().min(1), reason: z.string().max(500).optional() }), Admin.CurriculumRunDecision.extend({ removedCurriculum: z.boolean() }), 'web'),
  deleteLearningCurriculum: rpc(z.object({ curriculumId: z.string().min(1), allowSeed: z.boolean().optional() }), Admin.CurriculumPurge, 'web'),
  getLearningCurriculumPurge: rpc(z.object({ purgeId: z.string().uuid() }), Admin.CurriculumPurge, 'web'),
  rebuildCurriculumTree: rpc(z.object({ runId: z.string().min(1) }), Admin.CurriculumRunDecision, 'web'),
  getLearningPlaygroundFixtures: rpc(z.object({}), Admin.PlaygroundFixtures, 'web'),
  startLearningPlaygroundTurn: rpc(Admin.StartLearningPlaygroundTurn, Admin.RunId, 'web'),
  getLearningPlaygroundTurn: rpc(Admin.RunId, Admin.LearningPlaygroundTurn, 'web'),
  /** A desktop client with no access to this machine's disk sends its transcripts here. */
  uploadTranscript: rpc(UploadTranscriptInput, UploadTranscriptOutput, 'remote'),
  getTranscriptUploadState: rpc(GetTranscriptUploadStateInput, GetTranscriptUploadStateOutput, 'remote'),
  // learner-desktop (docs/learner-desktop-api.md); device keys hold scope `device`.
  recordHabitEvents: rpc(Desktop.RecordHabitEventsInput, Desktop.RecordHabitEventsOutput, 'desktop'),
  recordCallTranscripts: rpc(Desktop.RecordCallTranscriptsInput, Desktop.RecordCallTranscriptsOutput, 'desktop'),
  archiveConversationDocuments: rpc(Desktop.ArchiveConversationDocumentsInput, Desktop.ArchiveConversationDocumentsOutput, 'desktop'),
  /** Meeting transcripts from any provider (raw, or normalised speech); the server designates the learner's lines. biztools forwards each Read.ai delivery here. */
  recordCalls: rpc(CallIngest.RecordCallsInput, CallIngest.RecordCallsOutput, 'desktop'),
  recordAppHeartbeat: rpc(Desktop.RecordAppHeartbeatInput, Desktop.RecordAppHeartbeatOutput, 'desktop'),
  /** Every URL this server advertises to the device, and how the server sees the device's pairing. */
  getPairingEndpoints: rpc(Desktop.GetPairingEndpointsInput, Desktop.GetPairingEndpointsOutput, 'desktop'),
  /** Pairing: the approved pairing session (Bearer) exchanged for the device's API key (desktop.ts, "Pairing"). */
  exchangeDeviceSession: rpc(Desktop.ExchangeDeviceSessionInput, Desktop.ExchangeDeviceSessionOutput, 'desktop'),
  /** Pairing, after the key is stored: signs the pairing session out (desktop.ts, "Pairing"). */
  confirmDeviceKey: rpc(Desktop.ConfirmDeviceKeyInput, Desktop.ConfirmDeviceKeyOutput, 'desktop'),
  /** The web UI inside the app: a short web session as the device's owner (desktop.ts, "The web UI inside the app"). */
  createWebSession: rpc(Desktop.CreateWebSessionInput, Desktop.CreateWebSessionOutput, 'desktop'),
  // CI test devices (docs/specs/server-desktop-pairing.md): the `ci-mint` credential only.
  createTestDevice: rpc(Desktop.CreateTestDeviceInput, Desktop.CreateTestDeviceOutput, 'desktop'),
  revokeTestDevice: rpc(Desktop.RevokeTestDeviceInput, Desktop.RevokeTestDeviceOutput, 'desktop'),
  seedMasteryGain: rpc(Desktop.SeedMasteryGainInput, Desktop.SeedMasteryGainOutput, 'desktop'),
  /** The deployed Speaking Coach design (read-only GrowthBook key, cached). */
  getSpeakingCoachDesign: rpc(z.object({}), Desktop.SpeakingCoachDesign, 'desktop'),
  // Mastery notifications (docs/specs/mastery-notifications.md): the device key reads the learner's; the web reads with its admin session.
  getMasteryNotifications: rpc(Mastery.GetMasteryNotificationsInput, Mastery.GetMasteryNotificationsOutput, 'desktop'),
  getBaselineStatus: rpc(z.object({}), Mastery.BaselineStatus, 'desktop'),
  recordNotificationFeedback: rpc(Mastery.RecordNotificationFeedbackInput, Mastery.RecordNotificationFeedbackOutput, 'desktop'),
  getMasteryProgress: rpc(Mastery.GetMasteryProgressInput, Mastery.MasteryProgress, 'web'),
  // Honest statistics (docs/specs/mastery-change-statistics.md): signed change with an interval, and the holdout's effect.
  getMasteryChanges: rpc(Mastery.GetMasteryChangesInput, Mastery.MasteryChanges, 'web'),
  getHoldoutEffect: rpc(z.object({}), Mastery.HoldoutEffect, 'web'),
} as const

export type RpcName = keyof typeof RPC
export type RpcInput<N extends RpcName> = z.input<(typeof RPC)[N]['input']>
export type RpcOutput<N extends RpcName> = z.output<(typeof RPC)[N]['output']>

/** A non-2xx RPC answer. `message` mirrors the server's `{ message }` body; the status stays in the text for log grepping. */
export class RpcError extends Error {
  constructor(readonly rpc: string, readonly status: number, message: string) {
    super(`Learning ${rpc} HTTP ${status}: ${message}`)
    this.name = 'RpcError'
  }
}

export interface ClientOptions {
  /** Origin of the Learner server, e.g. `http://127.0.0.1:3010`. Empty for same-origin (the web app). */
  baseUrl?: string
  /** Device or machine API key (the hook, the uploader). */
  apiKey?: string
  /** Session token (the app: createWebSession). With neither, the browser's session cookie authenticates. */
  token?: string
  fetch?: typeof fetch
}

/** Typed `POST /rpc/<name>`; the response is validated against the contract. */
export function createLearnerClient({ baseUrl = '', apiKey, token, fetch: doFetch = fetch }: ClientOptions = {}) {
  return async function call<N extends RpcName>(name: N, data: RpcInput<N>, options: { timeoutMs?: number; validate?: boolean } = {}): Promise<RpcOutput<N>> {
    const response = await doFetch(`${baseUrl}/rpc/${name}`, {
      method: 'POST', credentials: apiKey || token ? 'omit' : 'include', redirect: 'error',
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ data }),
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
    })
    if (!response.ok) {
      const text = await response.text()
      let message = text.slice(0, 1500)
      try { message = (JSON.parse(text) as { message?: string }).message ?? message } catch { /* not JSON */ }
      throw new RpcError(name, response.status, message)
    }
    const body = await response.json()
    return (options.validate === false ? body : RPC[name].output.parse(body)) as RpcOutput<N>
  }
}
export type LearnerClient = ReturnType<typeof createLearnerClient>
