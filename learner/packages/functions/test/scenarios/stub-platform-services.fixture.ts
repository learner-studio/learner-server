import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pikkuPlatformServices, pikkuServerLifecycle } from '@pikku/core/lifecycle'
import type { SingletonServices } from '../../src/application-types.js'

/**
 * The scenario stack's fakes, and nothing else: scripts/scenarios.ts passes this module as a SECOND
 * `--platform-services`, after the real one (src/platform-services.ts), to its API and its workers. A service it
 * returns replaces the one services.ts would build. No runtime code imports it, and the release build never names it
 * (tests/separation.test.ts). Its state lives in files under LEARNER_SCENARIO_STUB_DIR, so the API reads what a worker
 * wrote and a killed worker's successor sees it.
 *
 * - learningCliVectorE2E: prepare records the run; the model call fails, recording nothing; failAndClean (the
 *   workflow's failure handler) records the error once, as the real service does: a re-run keeps the first, and
 *   counts itself in cleanupCounts.handlerRuns.
 * - The fault hold (serverLifecycle): with LEARNER_SCENARIO_HOLD_SUBMIT_FOR=<email>, that user's stored-assessment
 *   lookups never answer. The submit RPC makes that lookup between its feedback write and its decision write, so an
 *   API started with it holds the submit there for the runner to kill (scripts/scenarios.ts, crash-submit).
 */
type CliVectorE2E = SingletonServices['learningCliVectorE2E']
type Summary = Awaited<ReturnType<CliVectorE2E['inspect']>>

let holdFor: string | undefined

export const createPlatformServices = pikkuPlatformServices<SingletonServices>((env) => {
  holdFor = env.LEARNER_SCENARIO_HOLD_SUBMIT_FOR
  const dir = env.LEARNER_SCENARIO_STUB_DIR
  if (!dir) throw new Error('LEARNER_SCENARIO_STUB_DIR is not set: this module is only for scripts/scenarios.ts')
  mkdirSync(join(dir, 'cli-vector'), { recursive: true })
  const file = (runId: string) => join(dir, 'cli-vector', `${runId}.json`)
  const read = (runId: string): Summary | null => { try { return JSON.parse(readFileSync(file(runId), 'utf8')) } catch { return null } }
  const write = (run: Summary) => { writeFileSync(file(run.runId), JSON.stringify(run)); return run }
  const inspect = async (runId: string) => { const run = read(runId); if (!run) throw new Error('CLI vector E2E run not found'); return run }

  const learningCliVectorE2E = {
    prepare: async (input: { runId: string; sessionId: string }, workflowRunId: string) => read(input.runId) ?? write({
      runId: input.runId, workflowRunId, provider: 'claude', model: 'haiku', sessionId: input.sessionId, markerSha256: '', promptSha256: '',
      replySha256: null, promptBytes: 0, replyBytes: null, sourcePath: '', sourceId: null, archiveRunId: null, versionIds: [], observationIds: [],
      messageIds: [], chunkIds: [], operationIds: [], callAttempts: 0, masteryExcluded: true, status: 'prepared', startedAt: new Date().toISOString(),
      cliCompletedAt: null, archivedAt: null, indexedAt: null, cleanedAt: null, timings: {}, cleanupCounts: {}, error: null,
    }),
    call: async ({ runId }: { runId: string }) => {
      write({ ...await inspect(runId), callAttempts: 1, status: 'call_started' })
      throw new Error('the stub model call failed')
    },
    inspect,
    inspectOrNull: async (runId: string) => read(runId),
    // cleanupCounts.handlerRuns counts the handler's runs, so a scenario can see a killed handler ran again.
    failAndClean: async (runId: string, error: unknown) => {
      const run = await inspect(runId)
      const handlerRuns = Number(run.cleanupCounts.handlerRuns ?? 0) + 1
      return write(run.cleanedAt ? { ...run, cleanupCounts: { handlerRuns } }
        : { ...run, status: 'failed', error: String(error), cleanedAt: new Date().toISOString(), cleanupCounts: { handlerRuns } })
    },
  } as unknown as CliVectorE2E
  return { learningCliVectorE2E }
})

export const serverLifecycle = pikkuServerLifecycle<SingletonServices>({
  beforeStart: ({ learningVectorTurns, kysely, logger }) => {
    if (!holdFor) return
    const lookup = learningVectorTurns.lookupAssessments.bind(learningVectorTurns)
    learningVectorTurns.lookupAssessments = async (userId, graphs) => {
      const user = await kysely.selectFrom('user').select('email').where('id', '=', userId).executeTakeFirst()
      if (user?.email !== holdFor) return lookup(userId, graphs)
      logger.warn(`scenario-hold: ${holdFor}'s submit is held before its decision`)
      return new Promise<never>(() => {})
    }
  },
})
