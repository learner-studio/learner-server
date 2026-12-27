import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { bindDatabase, createDatabase } from '@learner/core/db/handle.js'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'
import { EPISODE_IDLE_GAP_MINUTES, buildEpisode } from '@learner/core/lib/learning/learning-episodes.js'
import { LearningEpisodeStore } from '@learner/core/services/learning-episode-store.js'
import { call } from '../../../test/fixtures/call.js'
import { seedConversation, steeringAnswer } from '../../../test/fixtures/episode-seed.js'
import { admitLearningEpisodesStep, buildLearningEpisodeStep, claimLearningEpisodePassStep, judgeLearningEpisodeStep, settleLearningEpisodePassStep } from './learning-episodes.function.js'

process.env.LEARNING_LOCAL_MVP_ENABLED = 'true'
process.env.LEARNING_PAUSE_FILE = '/nonexistent/learning-admission-paused'
/**
 * learningEpisodeAnalysisWorkflow's step bodies in its order, and the admission that starts it, on this file's OWN
 * database with a fake judge. Every text is synthetic.
 */
const url = await ownTestDatabaseUrl('episode')
const OWNER = 'episode-test-owner'

describe.skipIf(!url)('conversation episodes (learner_episode_test_<checkout>)', () => {
  const handle = bindDatabase(createDatabase(url!, { max: 4, applicationName: 'learner-episode-test' }))
  const store = new LearningEpisodeStore(handle.kysely as never)
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await handle.query(sql, params)) as unknown as { rows: T[] }
  const judge = { calls: 0, async callLLMWithStructuredOutput(input: Record<string, unknown>) {
    judge.calls++
    const first = /\nm1 \| user \| [^|]+\| "([^"]{20})/.exec(input.prompt as string)![1]!
    return (input.parseFn as (raw: unknown) => unknown)(steeringAnswer(first))
  } }
  const starts: Array<{ userId: string; sessionId: string; dispatchId: string; runId: string }> = []
  const services = { locks: { withLock: (_site: string, _key: string, fn: () => Promise<unknown>) => fn() }, learningEpisodeStore: store, llmService: judge } as never
  // A started run, as the workflow service leaves it: the coalescer finds it by its dispatch id.
  const wire = { rpc: { startWorkflow: async (workflow: string, input: { userId: string; sessionId: string; dispatchId: string }) => {
    const runId = randomUUID()
    await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input) VALUES($1, $2, 'running', $3)`, [runId, workflow, JSON.stringify(input)])
    starts.push({ ...input, runId })
    return { runId }
  } } } as never
  const admit = () => call(admitLearningEpisodesStep, services, {}, wire)
  beforeAll(async () => {
    // One owner with automatic paid work on. Whatever an earlier run of this file left is admitted and settled first.
    await q(`DELETE FROM learning_reactive_settings`)
    await q(`INSERT INTO learning_reactive_settings(user_id,enabled,config,revision) VALUES($1,true,'{"enabled":true,"assessmentEnabled":true}','episode-test')`, [OWNER])
    await admit()
    await q(`UPDATE learning_episode_admission SET captured_generation=requested_generation, dispatch_id=NULL, run_id=NULL, active_slot=NULL, attempts=0`)
  }, 60_000)
  afterAll(() => handle.close())

  const admission = async (conversationId: string) => (await q<{ requested_generation: string; captured_generation: string; dispatch_id: string | null; attempts: number }>(
    'SELECT requested_generation, captured_generation, dispatch_id, attempts FROM learning_episode_admission WHERE conversation_id=$1', [conversationId])).rows[0]
  /** The pass the coalescer started, run as the workflow runs it. */
  const runPass = async () => {
    const start = starts.at(-1)!
    const pass = await call(claimLearningEpisodePassStep, services, start, {} as never)
    const { artifactId } = await call(buildLearningEpisodeStep, services, pass, {} as never)
    const judged = await call(judgeLearningEpisodeStep, services, { artifactId: artifactId!, replicate: 0 }, {} as never)
    const again = await call(judgeLearningEpisodeStep, services, { artifactId: artifactId!, replicate: 0 }, {} as never)
    await call(settleLearningEpisodePassStep, services, pass, {} as never)
    await q(`UPDATE workflow_runs SET status='completed' WHERE workflow_run_id=$1`, [start.runId])
    return { pass, artifactId: artifactId!, judged, again }
  }

  test('a closed conversation is admitted once, judged once with quotes and a cited note, and settled; an open one waits', async () => {
    const closed = await seedConversation(handle.kysely as never, OWNER, 2, EPISODE_IDLE_GAP_MINUTES + 10)
    const open = await seedConversation(handle.kysely as never, OWNER, 2, 5)
    expect(await admit()).toEqual({ admitted: 1, started: 1 })
    // Replayed (the step ran again after a crash): no second admission, no second run.
    expect(await admit()).toEqual({ admitted: 0, started: 0 })
    expect(await admission(open)).toBeUndefined()
    expect(await admission(closed)).toMatchObject({ requested_generation: '1', captured_generation: '0', attempts: 1 })

    const { artifactId, judged, again } = await runPass()
    expect([judged.status, again, judge.calls]).toEqual(['completed', judged, 1])
    expect(await admission(closed)).toMatchObject({ requested_generation: '1', captured_generation: '1', dispatch_id: null, attempts: 0 })
    const [evaluation] = await store.listEvaluations(OWNER, 10, closed)
    expect(evaluation).toMatchObject({ artifactId, replicate: 0, status: 'completed' })
    expect(JSON.stringify(evaluation!.artifact)).not.toContain('Synthetic')
    expect(evaluation!.judgment!.note!.attempted.refs).toEqual([evaluation!.artifact.turns[0]!.refId])
    const evidence = (await q<{ ref_id: string; quote: string }>('SELECT ref_id, quote FROM learning_outcome_steering_evidence WHERE evaluation_id=$1', [evaluation!.evaluationId])).rows
    expect(evidence).toHaveLength(8)
    expect(evidence[0]).toEqual({ ref_id: evaluation!.artifact.turns[0]!.refId, quote: 'Synthetic request 0 ' })
  }, 120_000)

  test('one exchange is recorded abstained with no model call', async () => {
    const short = await seedConversation(handle.kysely as never, OWNER, 1, EPISODE_IDLE_GAP_MINUTES + 10)
    await admit()
    const calls = judge.calls
    const { judged } = await runPass()
    expect([judged.status, judge.calls - calls]).toEqual(['abstained', 0])
    expect((await store.listEvaluations(OWNER, 10, short))[0]!.judgment!.note).toBeNull()
  }, 120_000)

  test('a conversation that went on has no artifact; a closure that failed three passes is settled unjudged', async () => {
    const conversation = await seedConversation(handle.kysely as never, OWNER, 2, EPISODE_IDLE_GAP_MINUTES + 10)
    await admit()
    const start = starts.at(-1)!
    // Read as it was a minute after the last message: not closed yet.
    expect(await buildEpisode(store, start, undefined, Date.now() - (EPISODE_IDLE_GAP_MINUTES + 9) * 60_000)).toBeNull()
    await q(`UPDATE workflow_runs SET status='failed' WHERE workflow_run_id=$1`, [start.runId])
    await q(`UPDATE learning_episode_admission SET attempts=3 WHERE conversation_id=$1`, [conversation])
    // The first pass frees the failed run's slot; the next settles the exhausted row.
    await admit()
    await admit()
    expect(await admission(conversation)).toMatchObject({ requested_generation: '1', captured_generation: '1', dispatch_id: null, attempts: 0 })
  }, 120_000)
})
