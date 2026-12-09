import { addError } from '@pikku/core/errors'
import { APIError } from 'better-auth/api'
import { JsonConsoleLogger, LocalSecretService, LocalVariablesService } from '@pikku/core/services'
import type { PgBossQueueService } from '@pikku/queue-pg-boss'
import { PgKyselyWorkflowRunService, PgKyselyWorkflowService } from '@pikku/kysely-postgres'
import { CFWorkerSchemaService } from '@pikku/schema-cfworker'
import { pikkuServices, pikkuWireServices } from '#pikku/setup'
import type { Kysely } from 'kysely'
import type { DB } from '@learner/core/db/db.types.js'
import { bindDatabase, createDatabase, databaseOf, type DatabaseHandle } from '@learner/core/db/handle.js'
import * as errors from '@learner/core/runtime/errors.js'
import type { QueueCancellationService } from '@learner/core/runtime/index.js'
import { setRuntimeRole } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { LEARNING_CURRICULA } from '@learner/core/functions/learning/computer-science-seed.js'
import { defaultLosslessArchiveInventory } from '@learner/core/lib/learning/lossless-archive-files.js'
import { transcriptUploadRoots } from '@learner/core/lib/learning/transcript-uploads.js'
import { desktopSpoolRoot } from '@learner/core/lib/learning/learner-desktop-transcripts.js'
import { LearnerDesktopHabitsStore } from '@learner/core/services/learner-desktop-habits-store.js'
import { hindsightRealtimeConsolidationConfig } from '@learner/core/lib/learning/hindsight-realtime-consolidation.js'
import { LearningSemanticIndexService } from '@learner/core/services/learning-semantic-index-service.js'
import { LearningCurriculumStore } from '@learner/core/services/learning-curriculum-store.js'
import { LearningCurriculumGenerationStore } from '@learner/core/services/learning-curriculum-generation-store.js'
import { LearningEpisodeStore } from '@learner/core/services/learning-episode-store.js'
import { LearningTranscriptArchiveService } from '@learner/core/services/learning-transcript-archive-service.js'
import { LearningHindsightConsolidationTriggerService } from '@learner/core/services/learning-hindsight-consolidation-trigger-service.js'
import { LearningLosslessArchiveService } from '@learner/core/services/learning-lossless-archive-service.js'
import { LearningExposureService } from '@learner/core/services/learning-exposure-service.js'
import { LearningExposureIngestService } from '@learner/core/services/learning-exposure-ingest-service.js'
import { LearningLosslessArchiveSyncService } from '@learner/core/services/learning-lossless-archive-sync-service.js'
import { LearningCliVectorE2EService } from '@learner/core/services/learning-cli-vector-e2e-service.js'
import { LearningConceptAssessmentService } from '@learner/core/services/learning-concept-assessment.js'
import { LearningVectorTurnService } from '@learner/core/services/learning-vector-turn-service.js'
import { TelemetryOutboxService } from '@learner/core/services/telemetry-outbox-service.js'
import { LLMService } from '@learner/llm/services/llm-service.js'
import { TypeSafeDecisionService } from '@learner/llm/services/typesafe-decision-service.js'
import { DEFAULT_DECISION_SELECTION } from '@learner/llm/lib/llm/model-catalog.js'
import { LangfuseTelemetryDestination, registerTelemetryOutbox } from '@learner/llm/lib/llm/learning-experiment-langfuse-transport.js'
import { AdvisoryLockService } from './runtime/locks.js'
import { FirecrawlMarkdownReader, type MarkdownReader } from './runtime/markdown-reader.js'
import type { PgBossJobs } from './platform-services.js'
import { sessionForUser } from './auth.js'
import type { SingletonServices } from './application-types.js'

/**
 * Every service a Learner function can receive, built once per process.
 *
 * Construction order and configuration mirror the previous host's bootstrap
 * for the Learning services. The runtime injects the database, the workflow
 * services and the logger; the platform module (platform-services.ts) the
 * queue, scheduler and cancellation on pg-boss. Environment is read here, in
 * config.ts and in the platform module only; services receive plain values.
 */
export interface LearnerServices {
  db: DatabaseHandle
  kysely: Kysely<DB>
  queueService: PgBossQueueService
  queueCancellationService: QueueCancellationService
  locks: AdvisoryLockService
  workflowService: PgKyselyWorkflowService
  workflowRunService: PgKyselyWorkflowRunService
  markdownReader: MarkdownReader
  llmService: LLMService
  typesafeDecision: TypeSafeDecisionService
  telemetryOutbox: TelemetryOutboxService
  learningSemanticIndex: LearningSemanticIndexService
  learningCurriculumStore: LearningCurriculumStore
  learningCurriculumGenerationStore: LearningCurriculumGenerationStore
  learningEpisodeStore: LearningEpisodeStore
  learningTranscriptArchiveService: LearningTranscriptArchiveService
  learningHindsightConsolidationTriggerService: LearningHindsightConsolidationTriggerService
  learningLosslessArchiveService: LearningLosslessArchiveService
  learningExposureService: LearningExposureService
  learningExposureIngestService: LearningExposureIngestService
  learningLosslessArchiveSyncService: LearningLosslessArchiveSyncService
  learningCliVectorE2E: LearningCliVectorE2EService
  learningConceptAssessment: LearningConceptAssessmentService
  learningVectorTurns: LearningVectorTurnService
  /** GrowthBook's REST API for getSpeakingCoachDesign: LEARNER_GROWTHBOOK_READ_URL and the secret LEARNER_GROWTHBOOK_READ_KEY (a `readonly` key; absent, it answers 503). */
  growthbookRead: { url: string; key: string | undefined }
  /** learner-desktop's writer into the `habits` database; throws when LEARNER_HABITS_DATABASE_URL is unset. */
  learnerDesktopHabits: (() => LearnerDesktopHabitsStore) & { stop(): Promise<void> }
  /** The worker's queue consumers and schedules (platform-services.ts). */
  jobs: PgBossJobs
}

// The shared error classes keep their HTTP status under Pikku.
for (const ErrorClass of Object.values(errors)) {
  if (typeof ErrorClass === 'function' && ErrorClass.prototype instanceof errors.HttpError) {
    const sample = Reflect.construct(ErrorClass, ['']) as errors.HttpError
    addError(ErrorClass, { status: sample.status, message: sample.message || ErrorClass.name })
  }
}
// The session middleware hands `x-api-key` to Better Auth's getSession, which THROWS for an unknown, revoked or
// expired key (enableSessionForAPIKeys). That is a credential rejection, so 401, not a 500 a desktop would retry;
// an outage is a pg error, not an APIError, and still surfaces.
addError(APIError, { status: 401, message: 'Invalid API key' })

/**
 * Every service a Learner function receives, built once per process on what the runtime and the platform module
 * inject: the database connection (`pikku dev` / `pikku serve` open it from `postgresUrl`), Pikku's Postgres workflow
 * services, and the pg-boss queue. A missing or in-memory one refuses to start: work must survive a restart.
 */
export const createSingletonServices = pikkuServices(async (config, existing) => {
  setRuntimeRole(config.role)
  const env = process.env
  const variables = existing?.variables ?? new LocalVariablesService()
  const secrets = existing?.secrets ?? new LocalSecretService(variables)
  const logger = existing?.logger ?? new JsonConsoleLogger()
  const schema = existing?.schema ?? new CFWorkerSchemaService(logger)
  if (!existing?.kysely) throw new Error('kysely service was not injected by the runtime (pikku dev / serve)')
  const db = bindDatabase(databaseOf(config.postgresUrl, existing.kysely))
  const kysely = db.kysely

  const { workflowService, workflowRunService, queueService, queueCancellationService, jobs } = existing
  if (!(workflowService instanceof PgKyselyWorkflowService) || !(workflowRunService instanceof PgKyselyWorkflowRunService)) {
    throw new Error('the runtime injected no Postgres workflow service (are the workflow tables migrated?)')
  }
  if (!jobs || !queueService || !queueCancellationService) throw new Error('no pg-boss queue: run with --platform-services ./packages/functions/src/platform-services.ts')
  const locks = new AdvisoryLockService({ connectionString: config.postgresUrl })

  // Optional secrets (secrets.ts), from the units' EnvironmentFiles: absent, typed decisions are off and the Speaking
  // Coach design answers 503.
  const { TYPESAFE_API_KEY: typeSafeKey, LEARNER_GROWTHBOOK_READ_KEY: growthbookKey } = await secrets.getSecrets(['TYPESAFE_API_KEY', 'LEARNER_GROWTHBOOK_READ_KEY'])
  const growthbookRead = { url: (env.LEARNER_GROWTHBOOK_READ_URL || 'http://127.0.0.1:3201').replace(/\/+$/, ''), key: growthbookKey && String(growthbookKey.reveal()) }
  const typesafeDecision = new TypeSafeDecisionService(typeSafeKey && String(typeSafeKey.reveal()), fetch, {
    provider: env.DECISION_MODEL_PROVIDER ?? DEFAULT_DECISION_SELECTION.provider,
    model: env.DECISION_MODEL ?? DEFAULT_DECISION_SELECTION.model,
  })
  const telemetryOutbox = new TelemetryOutboxService(db.query, { langfuse: new LangfuseTelemetryDestination() },
    () => queueService.add('telemetry.outbox', {}, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } }))
  registerTelemetryOutbox(telemetryOutbox)

  const learningSemanticIndex = new LearningSemanticIndexService(kysely, {
    enabled: env.LEARNING_SEMANTIC_INDEX_ENABLED === 'true',
    scheduleEnabled: env.LEARNING_SEMANTIC_INDEX_SCHEDULE_ENABLED === 'true',
  })
  const learningCurriculumStore = new LearningCurriculumStore(kysely)
  const learningCurriculumGenerationStore = new LearningCurriculumGenerationStore(kysely)
  if (config.role === 'api') await learningCurriculumStore.syncSeeds(LEARNING_CURRICULA)
  const learningEpisodeStore = new LearningEpisodeStore(kysely)
  const uploadRoots = transcriptUploadRoots(config.transcriptUploadRoot)
  const learningTranscriptArchiveService = LearningTranscriptArchiveService.local(kysely, {
    ...(env.LEARNING_OPENAI_SESSION_ROOT ? { openaiRoot: env.LEARNING_OPENAI_SESSION_ROOT } : {}),
    ...(env.LEARNING_ANTHROPIC_LOG_ROOT ? { anthropicRoot: env.LEARNING_ANTHROPIC_LOG_ROOT } : {}),
    ...(env.LEARNING_GOOGLE_CONVERSATION_ROOT ? { googleRoot: env.LEARNING_GOOGLE_CONVERSATION_ROOT } : {}),
    extraRoots: [{ provider: 'anthropic', root: uploadRoots.claude }, { provider: 'openai', root: uploadRoots.codex }],
  })
  const learningHindsightConsolidationTriggerService = new LearningHindsightConsolidationTriggerService(kysely, hindsightRealtimeConsolidationConfig())
  const learningLosslessArchiveService = new LearningLosslessArchiveService(kysely)
  const learningExposureService = new LearningExposureService(kysely)
  const learningExposureIngestService = new LearningExposureIngestService(kysely, learningLosslessArchiveService, learningExposureService, {
    enabled: env.LEARNING_EXPOSURE_ENABLED === 'true',
    spoolRoot: env.LEARNING_OPENCLAW_ARCHIVE_SPOOL ?? '/root/.openclaw/learning-archive',
    drainEnabled: env.LEARNING_EXPOSURE_DRAIN_ENABLED === 'true',
    ...(env.LEARNING_OPENCLAW_HISTORY_DATABASE ? { historyDatabasePath: env.LEARNING_OPENCLAW_HISTORY_DATABASE } : {}),
    confirmedHumanSenderIds: (env.LEARNING_OPENCLAW_HUMAN_SENDER_IDS ?? '').split(',').filter(Boolean),
  })
  const losslessArchiveInventory = defaultLosslessArchiveInventory()
  const losslessRootOverrides: Record<string, string | undefined> = {
    'codex-sessions': env.LEARNING_OPENAI_SESSION_ROOT,
    'claude-projects': env.LEARNING_ANTHROPIC_LOG_ROOT,
    'antigravity-conversations': env.LEARNING_GOOGLE_CONVERSATION_ROOT,
    'codex-lane-journals': env.LEARNING_CODEX_LANE_ROOT,
    'claude-lane-journals': env.LEARNING_CLAUDE_LANE_ROOT,
    'agy-lane-journals': env.LEARNING_AGY_LANE_ROOT,
  }
  // Per-lane executor journals: optional roots, one lane directory deep, event
  // journals only (a lane directory also holds working trees and pid files).
  const laneJournalMatch = String.raw`^[^/]+/events(\.\d{6})?\.jsonl$`
  losslessArchiveInventory.roots.push(
    { id: 'codex-lane-journals', provider: 'codex', path: '/var/tmp/codex-lanes', purpose: 'transcripts', capture: 'opaque', optional: true, match: laneJournalMatch },
    { id: 'claude-lane-journals', provider: 'claude', path: '/var/tmp/claude-lanes', purpose: 'transcripts', capture: 'opaque', optional: true, match: laneJournalMatch },
    { id: 'agy-lane-journals', provider: 'antigravity', path: '/var/tmp/agy-lanes', purpose: 'transcripts', capture: 'opaque', optional: true, match: laneJournalMatch },
    // learner-desktop chats and calls, spooled as Claude-format transcripts (learner-desktop-transcripts.ts).
    { id: 'desktop-uploads', provider: 'claude', path: desktopSpoolRoot(config.transcriptUploadRoot), purpose: 'transcripts', capture: 'opaque', optional: true, match: String.raw`^[a-z0-9][a-z0-9-]*/(chat|call)/[^/]+\.jsonl$` },
    // Transcripts uploaded by remote clients (uploadTranscript), one client directory deep.
    { id: 'claude-uploads', provider: 'claude', path: uploadRoots.claude, purpose: 'transcripts', capture: 'opaque', optional: true },
    { id: 'codex-uploads', provider: 'codex', path: uploadRoots.codex, purpose: 'transcripts', capture: 'opaque', optional: true },
  )
  for (const root of losslessArchiveInventory.roots) {
    const override = losslessRootOverrides[root.id]
    if (override) root.path = override
  }
  const drain = env.LEARNING_EXPOSURE_DRAIN_ENABLED === 'true'
  const learningLosslessArchiveSyncService = new LearningLosslessArchiveSyncService(kysely, learningLosslessArchiveService, {
    enabled: env.LEARNING_LOSSLESS_ARCHIVE_ENABLED === 'true',
    scheduleEnabled: env.LEARNING_LOSSLESS_ARCHIVE_SCHEDULE_ENABLED === 'true',
    inventory: losslessArchiveInventory,
    maxSources: drain ? 96 : 12,
    maxBytesPerSource: drain ? 64 * 1024 * 1024 : 4 * 1024 * 1024,
    sqliteMaxBytesPerPass: drain ? 128 * 1024 * 1024 : 4 * 1024 * 1024,
    ...(env.LEARNING_LOSSLESS_SQLITE_STAGING_ROOT ? { sqliteStagingRoot: env.LEARNING_LOSSLESS_SQLITE_STAGING_ROOT } : {}),
  })
  // A platform module's service wins: the scenario stack replaces it with a stub (scripts/scenarios.ts).
  const learningCliVectorE2E = existing.learningCliVectorE2E ?? new LearningCliVectorE2EService(
    kysely, learningLosslessArchiveSyncService, learningExposureIngestService, learningSemanticIndex,
    env.LEARNING_ANTHROPIC_LOG_ROOT ?? '/root/.claude/projects',
  )
  const llmService = new LLMService(variables)
  const learningConceptAssessment = new LearningConceptAssessmentService(learningCurriculumStore, llmService, typesafeDecision)
  const learningVectorTurns = new LearningVectorTurnService(kysely, learningConceptAssessment, learningCurriculumStore)

  // Opened on first use; the runtime stops it (its `stop`) with the other singletons.
  let habits: { handle: DatabaseHandle; store: LearnerDesktopHabitsStore } | undefined
  const learnerDesktopHabits = Object.assign(() => {
    if (!config.habitsDatabaseUrl) throw new Error('LEARNER_HABITS_DATABASE_URL is not set; learner-desktop habit uploads are unavailable')
    if (!habits) {
      const handle = createDatabase(config.habitsDatabaseUrl, { max: 2, applicationName: `learner-${config.role}-habits` })
      habits = { handle, store: new LearnerDesktopHabitsStore(handle.query) }
    }
    return habits.store
  }, { stop: async () => { await habits?.handle.close().catch(() => undefined) } })

  return {
    ...existing,
    config, variables, secrets, schema, logger, db, kysely, locks,
    queueService: queueService as PgBossQueueService, queueCancellationService, workflowService, workflowRunService,
    markdownReader: new FirecrawlMarkdownReader(config.firecrawlUrl),
    llmService, typesafeDecision, telemetryOutbox,
    learningSemanticIndex, learningCurriculumStore, learningCurriculumGenerationStore, learningEpisodeStore,
    learningTranscriptArchiveService, learningHindsightConsolidationTriggerService, learningLosslessArchiveService,
    learningExposureService, learningExposureIngestService, learningLosslessArchiveSyncService, learningCliVectorE2E,
    learningConceptAssessment, learningVectorTurns, learnerDesktopHabits, growthbookRead,
    // Steps, queue jobs and schedules run as the user that owns the run or job.
    sessionStore: {
      get: async (userId: string) => {
        const session = await sessionForUser(kysely, config, userId)
        return session ? { ...session, scopes: [...session.scopes] } : undefined
      },
      set: async () => {},
      clear: async () => {},
    },
    jobs,
  } satisfies Omit<SingletonServices, 'auth'>
})

export const createWireServices = pikkuWireServices(async () => ({}))
