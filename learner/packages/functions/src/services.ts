import type { Kysely } from 'kysely'
import { PgBoss } from 'pg-boss'
import { addError } from '@pikku/core/errors'
import { APIError } from 'better-auth/api'
import { ZodError } from 'zod'
import { JsonConsoleLogger, LocalSecretService, LocalVariablesService } from '@pikku/core/services'
import { PgBossQueueService, PgBossServiceFactory } from '@pikku/queue-pg-boss'
import { PgKyselyLeaseService, PgKyselyWorkflowRunService, PgKyselyWorkflowService } from '@pikku/kysely-postgres'
import type { KyselyPikkuDB } from '@pikku/kysely'
import { CFWorkerSchemaService } from '@pikku/schema-cfworker'
import { pikkuServices, pikkuWireServices } from '#pikku/setup'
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
import { PgBossCancellation } from './runtime/queue-cancellation.js'
import { sessionForUser } from './auth.js'
import type { SingletonServices } from './application-types.js'

/**
 * Every service a Learner function can receive, built once per process.
 *
 * Construction order and configuration mirror the previous host's bootstrap
 * for the Learning services; only the transport primitives (queue, locks,
 * workflows, logger) are Learner's own. Environment is read here and in
 * config.ts only; services receive plain values.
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
  learnerDesktopHabits: () => LearnerDesktopHabitsStore
  /** Only the worker consumes queues and runs schedules; the API enqueues and starts runs. */
  backgroundJobs: { start(): Promise<void>; stop(): Promise<void> }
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
// A body's own `Schema.parse` (a Zod-only rule Pikku's JSON-Schema validation cannot express: refine, transform, trim)
// is input validation too: 422 like Pikku's own, never a 500 a client would retry.
addError(ZodError, { status: 422, message: 'Invalid input' })

/**
 * Every service a Learner function receives, built once per process on the database connection the runtime
 * injects (`pikku dev` / `pikku serve` open it from `postgresUrl`). Queues are Pikku's pg-boss service and
 * workflows Pikku's Postgres workflow service.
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

  const boss = new PgBoss({ connectionString: config.postgresUrl, schema: env.LEARNER_PIKKU_PGBOSS_SCHEMA ?? 'learner_pikku_boss', max: config.bossPoolMax, application_name: `learner-pikku-boss-${config.role}` })
  boss.on('error', (error) => logger.error(`[pg-boss] ${(error as Error).message}`))
  const factory = new PgBossServiceFactory(boss)
  await factory.init()
  const queueService = new PgBossQueueService(boss)
  const workflowDb = existing.kysely as unknown as Kysely<KyselyPikkuDB>
  const leaseService = new PgKyselyLeaseService(workflowDb)
  await leaseService.init()
  const workflowService = new PgKyselyWorkflowService(workflowDb, { leaseService, queueConcurrency: Number(env.LEARNER_WORKFLOW_CONCURRENCY ?? 8) })
  await workflowService.init()
  const workflowRunService = new PgKyselyWorkflowRunService(workflowDb)
  // The standalone build starts schedulerService itself on every role, before the lifecycle's afterStart. Recurring
  // tasks start only once backgroundJobs has (the worker, under its fence, LEARNER_SCHEDULES_ENABLED=true).
  const schedulerService = factory.getSchedulerService()
  const startSchedules = schedulerService.start.bind(schedulerService)
  let started = false
  schedulerService.start = async () => { if (started) await startSchedules() }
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
  const learningCliVectorE2E = new LearningCliVectorE2EService(
    kysely, learningLosslessArchiveSyncService, learningExposureIngestService, learningSemanticIndex,
    env.LEARNING_ANTHROPIC_LOG_ROOT ?? '/root/.claude/projects',
  )
  const llmService = new LLMService(variables)
  const learningConceptAssessment = new LearningConceptAssessmentService(learningCurriculumStore, llmService, typesafeDecision)
  const learningVectorTurns = new LearningVectorTurnService(kysely, learningConceptAssessment, learningCurriculumStore)

  let habits: { handle: DatabaseHandle; store: LearnerDesktopHabitsStore } | undefined
  const learnerDesktopHabits = () => {
    if (!config.habitsDatabaseUrl) throw new Error('LEARNER_HABITS_DATABASE_URL is not set; learner-desktop habit uploads are unavailable')
    if (!habits) {
      const handle = createDatabase(config.habitsDatabaseUrl, { max: 2, applicationName: `learner-${config.role}-habits` })
      habits = { handle, store: new LearnerDesktopHabitsStore(handle.query) }
    }
    return habits.store
  }

  const close = async () => {
    await habits?.handle.close().catch(() => undefined)
    registerTelemetryOutbox(undefined)
    // SIGTERM: pg-boss's graceful stop (30 s, under the unit's TimeoutStopSec=60). A step still running at the end
    // is handed off, not lost (docs/operations/restart-safety.md).
    await schedulerService.stop().catch(() => undefined) // it unschedules through boss, so before boss stops
    await boss.stop().catch(() => undefined)
    await locks.close().catch(() => undefined)
  }
  const backgroundJobs = {
    async start() {
      if (started || config.role !== 'learning-worker') return
      started = true
      // The framework logs a worker that fails to register and skips it; a worker missing a queue must not boot
      // (the unit exits non-zero and systemd restarts it), so every error it reports while registering fails the start.
      const failures: unknown[] = []
      const registering = Object.assign(Object.create(logger) as typeof logger, { error: (...args: unknown[]) => { failures.push(args); logger.error(...(args as [string])) } })
      const registered = await factory.getQueueWorkers().registerQueues(registering)
      if (failures.length) throw new Error(`[jobs] ${failures.length} queue worker(s) failed to register; see the errors above`)
      logger.info(`[jobs] ${Object.keys(registered).length} queue worker(s) registered`)
      if (config.schedulesEnabled) await schedulerService.start()
      else logger.info('[jobs] schedules disabled (set LEARNER_SCHEDULES_ENABLED=true to run them)')
    },
    stop: close,
  }

  return {
    ...existing,
    config, variables, secrets, schema, logger, db, kysely, locks,
    queueService, queueCancellationService: new PgBossCancellation(boss),
    workflowService, workflowRunService, schedulerService,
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
    backgroundJobs,
  } satisfies Omit<SingletonServices, 'auth'>
})

export const createWireServices = pikkuWireServices(async () => ({}))
