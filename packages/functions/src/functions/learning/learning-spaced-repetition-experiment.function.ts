import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { ForbiddenError, NotFoundError } from '@learner/core/runtime/errors.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { LIVE_CATALOG_VERSION } from '@learner/core/lib/learning/learning-live-feedback.js'
import { submitLiveTurnFeedback } from '@learner/core/lib/learning/learning-live-turn.js'
import {
  EXPERIMENT_SESSION, SPACED_REPETITION_FIXTURE, SPACED_REPETITION_FIXTURE_HASH, SpacedRepetitionResult, caseById, casePolicy,
  cleanupSpacedRepetitionExperiment, evaluateSpacedRepetitionCase, experimentTurnId, exportSpacedRepetitionExperiment,
  seedSpacedRepetitionCase, spacedRepetitionRunProblems, summarizeSpacedRepetition, verifySpacedRepetitionExport, type SpacedRepetitionSummary,
} from '@learner/core/lib/learning/learning-spaced-repetition-experiment.js'
import { beginLearningFeedbackTurn } from './learning-live-feedback.function.js'
import { priorRun } from '../../runtime/start-once.js'
import { WorkflowRunStatus } from '@learner/core/lib/workflow/workflow-runs.js'

export const SpacedRepetitionRun = z.object({ runId: z.string().uuid(), export: z.boolean().default(false) })
export const SpacedRepetitionCaseRef = z.object({ runId: z.string().uuid(), caseId: z.string() })
export const SpacedRepetitionResults = z.object({ runId: z.string().uuid(), results: z.array(SpacedRepetitionResult) })
export const SpacedRepetitionAny = z.record(z.string(), z.unknown())
export const SpacedRepetitionPrepared = z.object({ fixture: z.string(), caseIds: z.array(z.string()) })
export const SpacedRepetitionVerifyInput = z.object({ runId: z.string().uuid(), expected: z.number().int() })

export const prepareSpacedRepetitionExperimentStep = pikkuSessionlessFunc({
  input: SpacedRepetitionRun, output: SpacedRepetitionPrepared,
  func: async () => ({ fixture: SPACED_REPETITION_FIXTURE_HASH, caseIds: SPACED_REPETITION_FIXTURE.cases.map((c) => c.id) }),
})

/** One prompt end to end: seed its fixture user, open the turn, submit the matches through the live
 * submit path under the case's policy, read the stored decision back. Re-running reseeds from scratch. */
export const runSpacedRepetitionCaseStep = pikkuSessionlessFunc({
  input: SpacedRepetitionCaseRef, output: SpacedRepetitionResult,
  func: async ({ config, kysely, learningVectorTurns, learningCurriculumStore, logger }, { runId, caseId }) => {
    const services = { config, kysely, learningVectorTurns, learningCurriculumStore, logger }
    const c = caseById(caseId)
    const graphs = await learningCurriculumStore.listGraphs()
    const { userId } = await seedSpacedRepetitionCase(runId, c, graphs, new Date())
    const session = { userId, scopes: ['admin'] }
    const turnId = experimentTurnId(runId, caseId)
    await beginLearningFeedbackTurn.func(services as never, { sessionId: EXPERIMENT_SESSION, turnId, message: c.message, foundationFirst: true, catalogVersion: LIVE_CATALOG_VERSION }, { session } as never)
    const started = Date.now()
    const submitted = await submitLiveTurnFeedback(services, userId, { sessionId: EXPERIMENT_SESSION, turnId, catalogVersion: LIVE_CATALOG_VERSION, matches: c.matches as never, taughtConceptIds: [] }, async () => casePolicy(c), new Set())
    const stored = (await metaDbQuery<{ review_concept_id: string | null }>('SELECT review_concept_id FROM learning_live_feedback_turns WHERE user_id=$1 AND session_id=$2 AND turn_id=$3', [userId, EXPERIMENT_SESSION, turnId])).rows[0]
    return evaluateSpacedRepetitionCase(c, submitted.guidance, stored?.review_concept_id ?? null, Date.now() - started)
  },
})

export const finishSpacedRepetitionExperimentStep = pikkuSessionlessFunc({
  input: SpacedRepetitionResults, output: SpacedRepetitionAny,
  func: async (_services, { runId, results }) => ({ ...summarizeSpacedRepetition(runId, results), removed: await cleanupSpacedRepetitionExperiment(runId) }),
})

export const exportSpacedRepetitionExperimentStep = pikkuSessionlessFunc({
  input: SpacedRepetitionResults, output: SpacedRepetitionAny,
  func: async (_services, { runId, results }) => exportSpacedRepetitionExperiment(runId, results),
})

export const verifySpacedRepetitionExportStep = pikkuSessionlessFunc({
  input: SpacedRepetitionVerifyInput, output: SpacedRepetitionAny,
  func: async (_services, { runId, expected }) => verifySpacedRepetitionExport(runId, expected),
})

export const SpacedRepetitionStarted = z.object({ workflowRunId: z.string() })

/** The operator's start for the experiment (only its test started it before ALL-41; codegen needs a starter, PKU563).
 * It seeds and then removes fixture users, so it refuses any database but a test one: `learner_test`, or a per-run
 * `learner_<kind>_test_<8 hex>` (own-test-database.ts). Once per `runId`: a retried call returns the run it started,
 * whose fixture users a second run's cleanup would otherwise delete under it. */
const TEST_DATABASE = /_test(_[0-9a-f]{8})?$/
export const startSpacedRepetitionExperiment = pikkuFunc({
  title: 'Start the spaced-repetition experiment (test databases only)', expose: true, scopes: ['admin'],
  input: SpacedRepetitionRun, output: SpacedRepetitionStarted,
  func: async ({ locks }, input, { session, rpc }) => {
    const db = (await metaDbQuery<{ db: string }>('SELECT current_database() AS db', [])).rows[0]!.db
    if (!TEST_DATABASE.test(db)) throw new ForbiddenError(`The spaced-repetition experiment writes fixture users; ${db} is not a test database`)
    return locks.withLock('learning-spaced-repetition', input.runId, async () => {
      const prior = await priorRun('learningSpacedRepetitionExperimentWorkflow', input, 'runId')
      if (prior) return { workflowRunId: prior.workflow_run_id }
      return { workflowRunId: (await rpc.startWorkflow('learningSpacedRepetitionExperimentWorkflow', input, { wire: { type: 'http', pikkuUserId: session.userId } })).runId }
    })
  },
})

export const SpacedRepetitionOutcome = z.object({ status: WorkflowRunStatus, problems: z.array(z.string()).nullable() })
/** A run's status and, once it completed, what it failed to show (spacedRepetitionRunProblems; [] for a clean run). */
export const getSpacedRepetitionExperiment = pikkuFunc({
  title: 'Read a spaced-repetition experiment run', expose: true, readonly: true, scopes: ['admin'],
  input: SpacedRepetitionStarted, output: SpacedRepetitionOutcome,
  func: async ({ workflowRunService }, { workflowRunId }) => {
    const run = await workflowRunService.getRun(workflowRunId)
    if (!run || run.workflow !== 'learningSpacedRepetitionExperimentWorkflow') throw new NotFoundError('Spaced-repetition run not found')
    const exported = (run.input as { export?: boolean }).export === true
    return { status: run.status, problems: run.status === 'completed' ? spacedRepetitionRunProblems(run.output as SpacedRepetitionSummary, { exported }) : null }
  },
})
