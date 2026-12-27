/**
 * The scenario runner's setup, and its checks of what the API does not show (scripts/scenarios.ts). `seed` writes a
 * case's rows and starts its run, as restart-recovery and reactive-stall-check did in process; `check` reads a crash
 * case's effects after it: replicates, readings, leases, reclaims, the model generations, the takeover log and the
 * fake CLI's paid calls. A run its scenario reads through an owner's RPC belongs to that virtual user (the operators
 * exist once the plain run has signed them in); the rest are synthetic. The runner gives it the server's environment.
 *
 *   bun seed.fixture.ts seed assessment|drift|episode|index|profile|stability|stall    -> `seeded <JSON>`, the case (Seeded)
 *   bun seed.fixture.ts clean stall                                        -> the stall owners' rows removed
 *   bun seed.fixture.ts check <check> '<Seeded>' <calls> <new worker log>  -> exit 1 with what differs
 */
import { deepStrictEqual } from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_LEARNING_POLICY } from '@learner/contract/learning/learning-policy.js'
import { metaDbQuery as q } from '@learner/core/lib/db-metadata/_shared.js'
import { addWeeks, selectDriftPanel } from '@learner/core/lib/learning/grader-drift-panel.js'
import { ASSESSMENT_MODEL, buildConceptAssessmentInput } from '@learner/core/lib/learning/learning-concept-assessment.js'
import { attemptFilesKey } from '@learner/core/lib/learning/llm-attempt-lease.js'
import { PROFILE_SESSION, profileCoalescer } from '@learner/core/lib/learning/learning-learner-profile.js'
import { DEFAULT_OUTCOME_EVALUATOR_CONFIG, parseOutcomeSteeringJudgment } from '@learner/core/lib/learning/outcome-steering.js'
import { conceptFromGraphs } from '@learner/core/services/learning-concept-assessment.js'
import { attemptDirectory } from '@learner/llm/lib/cli/durable-cli-call.js'
import { archivePlaygroundTurn } from '@learner/core/lib/learning/learning-playground-archive.js'
import { admitClosedConversations, buildEpisode, episodeCoalescer, selectSteeringPanel } from '@learner/core/lib/learning/learning-episodes.js'
import { purgeDriftFixtures, seedDriftReading } from '../fixtures/drift-seed.js'
import { seedConversation, steeringAnswer } from '../fixtures/episode-seed.js'

/** What a case's scenario reads (runs, by name) and what the runner needs: the fake model's answer and its call's files. */
export type Seeded = { runs: Record<string, string>; fake?: { name: string; answer: string }; key?: string; wrapperPid?: string; runId?: string }

const [mode, name, ...rest] = process.argv.slice(2)
const attemptFiles = (key: string) => attemptDirectory(attemptFilesKey(key, process.env.DATABASE_URL))
/** A virtual user's id (scripts/scenarios.ts signs them in on its plain run). */
const userOf = async (id: string) => {
  const user = (await q<{ id: string }>('SELECT id FROM "user" WHERE email=lower($1)', [`${id}@scenario.learner.invalid`])).rows[0]
  if (!user) throw new Error(`${id} has not signed in: the plain scenario run signs the operators in`)
  return user.id
}
// The stall check's owners: reactive grading switched on, the stalled one with a concept waiting.
const STALL_OWNERS = [['otherOperator', 'stalled', 8], ['operator', 'idle', 0]] as const
const unstall = async (userIds: string[]) => {
  for (const t of ['learning_reactive_admission', 'learning_reactive_settings']) await q(`DELETE FROM ${t} WHERE user_id=ANY($1)`, [userIds])
}

if (mode === 'clean') {
  const { bindDatabase, createDatabase } = await import('@learner/core/db/handle.js')
  const db = bindDatabase(createDatabase(process.env.DATABASE_URL!, { max: 2, applicationName: 'learner-scenario-clean' }))
  await unstall(await Promise.all(STALL_OWNERS.map(([id]) => userOf(id))))
  await db.close()
  process.exit(0)
}

if (mode === 'seed') {
  const { startingServices } = await import('../../scripts/starting-services.js')
  const { services, rpc, close } = await startingServices()
  const { workflowService } = services
  const seeded = async (): Promise<Seeded> => {
    if (name === 'assessment') {
      // Replicate grading on (merged into the stored policy, which other scenarios change too).
      const replicates = JSON.stringify({ gradingReplicates: 2 })
      await q(`INSERT INTO learning_policy_settings(config_key,settings,updated_by,updated_at) VALUES('default',$1::text::jsonb || $2::text::jsonb,'scenario-seed',now())
        ON CONFLICT(config_key) DO UPDATE SET settings=learning_policy_settings.settings || $2::text::jsonb`, [JSON.stringify(DEFAULT_LEARNING_POLICY), replicates])
      // One prepared manual run of the operator's, as `prepare` leaves it, on a concept of the seeded curriculum
      // (publishing version-guards against it). Its scenario reads it as the operator.
      const graphs = await services.learningCurriculumStore.listGraphs()
      const conceptId = graphs.flatMap((g) => g.concepts)[0]!.id
      const evidence = [{ id: 'm1', conversationId: 'c', role: 'user', text: 'I explained the synthetic concept.', occurredAt: '2026-10-01T12:00:00.000Z' }]
      const built = buildConceptAssessmentInput(conceptFromGraphs(graphs, conceptId), evidence, null)
      const runId = randomUUID()
      const snapshot = { ...built, evidence, prior: null, model: ASSESSMENT_MODEL, promptRevision: 'scenario-seed', indexStartedAt: new Date().toISOString() }
      await q(`INSERT INTO learning_concept_assessment_runs(run_id,user_id,request_id,concept_id,node_version,input_hash,snapshot) VALUES($1,$2,$1,$3,$4,$5,$6::text::jsonb)`,
        [runId, await userOf('operator'), conceptId, built.nodeVersion, `${built.inputHash}-${runId}`, JSON.stringify(snapshot)])
      const answer = JSON.stringify({ proposals: [{ conceptId, nodeVersion: built.nodeVersion, understandingPercent: 40, confidence: 'medium', demonstrated: [], gaps: [], nextCheck: 'Explain it.', needsReview: true }] })
      const key = `assessment:${runId}`
      return { runs: { grading: (await workflowService.startWorkflow('learningConceptAssessmentWorkflow', { runId }, { type: 'internal' }, rpc)).runId, assessment: runId }, fake: { name: runId, answer }, key, runId, wrapperPid: join(attemptFiles(key), 'call-1', 'wrapper.pid') }
    }
    if (name === 'drift') {
      // A one-item panel in a week of its own; the run regrades every panel, so earlier cases' go first.
      await purgeDriftFixtures(q, 'drift-%')
      const user = `drift-${randomUUID()}`
      const { conceptId } = await seedDriftReading(q, user, 0, 40)
      await selectDriftPanel(q, user, 1)
      const answer = JSON.stringify({ proposals: [{ conceptId, understandingPercent: 40, confidence: 'medium',
        demonstrated: [{ description: 'synthetic', sourceId: `m-0-${user}`, quote: 'Synthetic' }], gaps: [], nextCheck: 'Explain it.', needsReview: true }] })
      const week = addWeeks('2000-01-03', Math.floor(Math.random() * 5000))
      const key = `drift:${user}:0:${week}`
      return { runs: { grading: (await workflowService.startWorkflow('learningDriftPanelWorkflow', { week }, { type: 'internal' }, rpc)).runId }, fake: { name: user, answer }, key, wrapperPid: join(attemptFiles(key), 'call-1', 'wrapper.pid') }
    }
    if (name === 'index') {
      // One conversation of two turns in the archive, and the index run that embeds its four messages, started as startLearningIndex starts it.
      const conversationId = randomUUID(), userId = `scenario-index-${conversationId}`
      for (const n of [1, 2]) await archivePlaygroundTurn(services.learningLosslessArchiveService!, services.learningExposureService, { requestId: randomUUID(), conversationId, userId,
        provider: 'codex', message: `Scenario question ${n} about tide tables.`, response: `Scenario answer ${n} about tide tables.`, receivedAt: new Date().toISOString() })
      return { runs: { index: (await workflowService.startWorkflow('learningSemanticIndexWorkflow', {}, { type: 'internal' }, rpc)).runId, conversation: conversationId } }
    }
    if (name === 'episode') {
      // One closed two-exchange conversation, admitted for the operator (who reads its pass) as the index workflow's last
      // step admits it. Closures other cases left are admitted and settled first, so the pass started is this one's.
      const user = await userOf('operator')
      await admitClosedConversations(user)
      await q('UPDATE learning_episode_admission SET captured_generation=requested_generation WHERE user_id=$1', [user])
      const conversation = await seedConversation(services.kysely, user, 2, 45)
      await admitClosedConversations(user)
      const started: string[] = []
      await episodeCoalescer.dispatchArchiveSessions(async (data) => {
        started.push((await workflowService.startWorkflow('learningEpisodeAnalysisWorkflow', data, { type: 'internal' }, rpc)).runId)
        return started[0]!
      })
      return { runs: { grading: started[0]!, conversation }, fake: { name: `episode-${conversation}`, answer: steeringAnswer('keep the change small') } }
    }
    if (name === 'stability') {
      // The operator's panel is this case's one episode, already judged (replicate 0, as its pass leaves it); the run
      // judges it again three times.
      const user = await userOf('operator'), store = services.learningEpisodeStore
      await q('DELETE FROM learning_steering_panel_items WHERE user_id=$1', [user])
      await q('DELETE FROM learning_episode_artifacts WHERE user_id=$1', [user])
      const conversation = await seedConversation(services.kysely, user, 2, 45)
      await admitClosedConversations(user)
      const session = (await q<{ session_id: string }>('SELECT session_id FROM learning_episode_admission WHERE conversation_id=$1', [conversation])).rows[0]!
      await q('UPDATE learning_episode_admission SET captured_generation=requested_generation WHERE user_id=$1', [user])
      const artifact = (await store.getArtifact((await buildEpisode(store, { userId: user, sessionId: session.session_id }))!))!
      const answer = steeringAnswer('keep the change small')
      const { evaluation } = await store.reserveEvaluation(artifact.artifactId, DEFAULT_OUTCOME_EVALUATOR_CONFIG, 0)
      await store.completeEvaluation(evaluation.evaluationId, parseOutcomeSteeringJudgment(answer, artifact, await store.texts(artifact)))
      await selectSteeringPanel(user, q, 1)
      const { runId } = await workflowService.startWorkflow('learningSteeringStabilityWorkflow', { userId: user }, { type: 'internal' }, rpc)
      return { runs: { grading: runId, conversation }, fake: { name: `stability-${conversation}`, answer } }
    }
    if (name === 'profile') {
      // The operator's profile lane from empty, one graded concept with a difficulty of this case's own (so its inputs,
      // and the call they key, are new), marked due and admitted as a settled reactive pass does.
      const userId = await userOf('operator')
      for (const t of ['learning_learner_profiles', 'learning_learner_profile_calls', 'learning_learner_profile_admission', 'learning_learner_profile_notifications']) await q(`DELETE FROM ${t} WHERE user_id=$1`, [userId])
      const concept = (await services.learningCurriculumStore.listGraphs()).flatMap((g) => g.concepts)[0]!
      const runId = randomUUID()
      const assessment = { understandingPercent: 40, confidence: 'medium', gaps: [{ kind: 'observed_difficulty', description: `Synthetic difficulty ${runId}`, sourceId: `m-${runId}`, quote: 'Synthetic' }] }
      await q(`INSERT INTO learning_concept_assessment_runs(run_id,user_id,request_id,concept_id,node_version,input_hash,snapshot) VALUES($1,$2,$1,$3,'scenario-seed',$1,'{}')`, [runId, userId, concept.id])
      await q(`INSERT INTO learning_concept_assessment_cache(user_id,concept_id,node_version,input_hash,run_id,assessment) VALUES($1,$2,'scenario-seed',$3,$3,$4::text::jsonb)
        ON CONFLICT(user_id,concept_id) DO UPDATE SET run_id=EXCLUDED.run_id,input_hash=EXCLUDED.input_hash,assessment=EXCLUDED.assessment,assessed_at=now()`, [userId, concept.id, runId, JSON.stringify(assessment)])
      await profileCoalescer.markArchiveDirty(userId, PROFILE_SESSION, runId)
      await rpc.invoke('dispatchLearningLearnerProfileStep', {})
      const started = (await q<{ run_id: string | null }>('SELECT run_id FROM learning_learner_profile_admission WHERE user_id=$1', [userId])).rows[0]?.run_id
      if (!started) throw new Error('the profile lane did not admit the operator')
      const answer = JSON.stringify({ sentences: [{ text: 'A synthetic difficulty was observed.', cites: [`m-${runId}`] }] })
      return { runs: { grading: started, profileUser: userId }, fake: { name: runId, answer } }
    }
    // Each owner's check is its own run (input.userId owns it): otherOperator switched on 8 h ago with a concept waiting
    // 7 h and no settled pass, the operator idle. The runner removes these rows after (`clean`).
    const runs: Record<string, string> = {}
    const owners = await Promise.all(STALL_OWNERS.map(([id]) => userOf(id)))
    await unstall(owners)
    for (const [i, [, owner, hours]] of STALL_OWNERS.entries()) {
      const userId = owners[i]!
      await q(`INSERT INTO learning_reactive_settings(user_id,enabled,activated_at,config,revision)
        VALUES($1,true,now()-make_interval(hours=>$2::int),'{"enabled":true,"assessmentEnabled":true,"concurrency":4}','stall-check-fixture')`, [userId, hours])
      if (owner === 'stalled') await q(`INSERT INTO learning_reactive_admission(user_id,session_id,requested_generation,captured_generation,attempts,last_notified_at)
        VALUES($1,$2,1,0,0,now()-interval '7 hours')`, [userId, randomUUID()])
      runs[owner] = (await workflowService.startWorkflow('learningReactiveStallCheckWorkflow', { userId }, { type: 'internal' }, rpc)).runId
      runs[`${owner}User`] = userId
    }
    return { runs }
  }
  console.log(`seeded ${JSON.stringify(await seeded())}`)
  await close()
  process.exit(0)
}

// check
const { bindDatabase, createDatabase } = await import('@learner/core/db/handle.js')
bindDatabase(createDatabase(process.env.DATABASE_URL!, { max: 2, applicationName: 'learner-scenario-check' }))
const seeded = JSON.parse(rest[0]!) as Seeded
const calls = Number(rest[1])
const log = readFileSync(rest[2]!, 'utf8')
const runId = seeded.runId!, wf = seeded.runs.grading!
const rows = async <T>(sql: string) => (await q<T>(sql, [runId])).rows
const outcome = async () => ({
  replicates: (await rows<{ s: string }>(`SELECT receipt->>'status' AS s FROM learning_concept_assessment_replicates WHERE run_id=$1 ORDER BY replicate`)).map((r) => r.s),
  readings: (await rows<{ n: number }>('SELECT count(*)::int AS n FROM learning_mastery_readings WHERE run_id=$1'))[0]!.n,
  reclaims: (await rows<{ attempt_key: string; action: string }>(`SELECT attempt_key, action FROM learning_llm_attempt_reclaims WHERE attempt_key LIKE '%' || $1 || '%' ORDER BY id`))
    .map((r) => `${r.action} ${r.attempt_key.split(':')[0]}`),
})
// The main receipt's status the scenario reads (getLearningAssessmentRun).
const graded = { replicates: ['completed'], readings: 1 }
const without = (o: Awaited<ReturnType<typeof outcome>>, healed: string[]) => ({ ...o, reclaims: o.reclaims.filter((r) => !healed.includes(r)) })
const between = (lo: number, hi: number) => deepStrictEqual(calls >= lo && calls <= hi, true, `${calls} paid calls, not ${lo}..${hi}`)
/**
 * The model generations of the run's attempts in the telemetry outbox (what Langfuse receives), joined by the call
 * directory the lease's attempt key names. Ids and flags only, never text.
 */
const generations = async () => {
  const found: { attempt: string; adopted: boolean; session: string | null; label: string | null; traced: boolean }[] = []
  for (const { attempt_key: key } of await rows<{ attempt_key: string }>(`SELECT attempt_key FROM learning_llm_attempt_leases WHERE attempt_key LIKE '%' || $1 || '%' ORDER BY created_at`)) {
    const dir = attemptFiles(key).split('/').pop()!
    for (const { attrs } of (await q<{ attrs: Record<string, string> }>(`SELECT jsonb_object_agg(a->>'key', a->'value'->>'stringValue') AS attrs FROM telemetry_outbox,
      jsonb_array_elements(payload->'body'->'resourceSpans'->0->'scopeSpans'->0->'spans'->0->'attributes') a
      WHERE destination='langfuse' AND payload::text LIKE '%' || $1 || '%' GROUP BY telemetry_outbox.id`, [dir])).rows) {
      const meta = JSON.parse(attrs['langfuse.observation.metadata']!)
      found.push({ attempt: key.split(':')[0]!, adopted: meta.adopted, session: attrs['session.id'] ?? null, label: attrs['langfuse.trace.name'] ?? null, traced: typeof meta.pikkuTraceId === 'string' })
    }
  }
  return found
}

const checks: Record<string, () => Promise<void>> = {
  // The embed step ran again on the new worker: every chunk of the seeded conversation is indexed and has exactly one vector.
  index: async () => deepStrictEqual((await q(`SELECT c.status,(SELECT count(*)::int FROM learning_semantic_vectors v WHERE v.chunk_id=c.chunk_id) AS vectors
    FROM learning_semantic_index_chunks c JOIN learning_semantic_index_messages m USING(message_id) WHERE m.conversation_id=$1`, [seeded.runs.conversation])).rows,
    Array.from({ length: 4 }, () => ({ status: 'indexed', vectors: 1 }))),
  // SIGKILL to the worker mid main call: the new worker adopts the detached call. Main (once) + replicate 2.
  adopt: async () => {
    deepStrictEqual(await outcome(), { ...graded, reclaims: ['takeover assessment'] })
    deepStrictEqual(calls, 2)
    // Both calls reach Langfuse once each, the adopted one marked so, under the run (session), the step (trace name) and Pikku's trace id.
    deepStrictEqual(await generations(), [{ attempt: 'assessment', adopted: true, label: 'executeLearningConceptAssessmentStep', session: wf, traced: true },
      { attempt: 'replicate', adopted: false, label: 'executeLearningAssessmentReplicateStep', session: wf, traced: true }])
    // The leases and the takeover's audit row name the run and step; the audit row keeps the run it took the call from.
    const held = await rows<{ attempt_key: string; workflow_run_id: string; step_name: string }>(`SELECT attempt_key, workflow_run_id, step_name FROM learning_llm_attempt_leases
      WHERE attempt_key LIKE '%' || $1 || '%' UNION ALL SELECT attempt_key, workflow_run_id, step_name FROM learning_llm_attempt_reclaims WHERE attempt_key LIKE '%' || $1 || '%'`)
    deepStrictEqual(held.map((r) => [r.attempt_key.split(':')[0], r.workflow_run_id, r.step_name]).sort(), [['assessment', wf, 'executeLearningConceptAssessmentStep'],
      ['assessment', wf, 'executeLearningConceptAssessmentStep'], ['replicate', wf, 'executeLearningAssessmentReplicateStep']])
    deepStrictEqual(await rows(`SELECT detail->>'previousRunId' AS prev FROM learning_llm_attempt_reclaims WHERE action='takeover' AND attempt_key LIKE '%' || $1 || '%'`), [{ prev: wf }])
    deepStrictEqual(new RegExp(`llm-attempt-takeover[^}]*assessment:${runId}[^}]*${wf}`).test(log), true, 'no takeover in the new worker\'s log')
  },
  // SIGTERM to the worker mid replicate call: the stop hands the step over (no reclaim); nothing paid twice.
  handover: async () => { deepStrictEqual(await outcome(), { ...graded, reclaims: [] }); deepStrictEqual(calls, 2) },
  // The worker AND its CLI child (a control-group stop): the repeat-free call runs again, once at most. The heal is a
  // takeover (the next worker) or a wrapper-lost (the stopping worker's own retry). A SIGTERMed worker that retries the
  // call itself may reach the replicate before the runner's 15 s stop cap kills it: the next worker takes that over.
  rerun: async () => { deepStrictEqual(without(await outcome(), ['takeover assessment', 'wrapper-lost assessment', 'takeover replicate']), { ...graded, reclaims: [] }); between(3, 4) },
  // A metered backend never pays twice: never taken over, each refused claim recorded, no reading.
  metered: async () => {
    const o = await outcome()
    deepStrictEqual({ readings: o.readings, refused: [...new Set(o.reclaims)] }, { readings: 0, refused: ['refused assessment'] })
    deepStrictEqual(calls, 1)
  },
  // A drift regrade: the live child's result adopted (one call), or the killed call run again (free), once at most.
  regrade: async () => deepStrictEqual(calls, 1),
  // A profile: one call (adopted or handed over), one receipt, one revision, the lane idle again.
  profile: async () => {
    const user = [seeded.runs.profileUser!]
    deepStrictEqual(calls, 1)
    deepStrictEqual((await q(`SELECT receipt->>'status' AS status FROM learning_learner_profile_calls WHERE user_id=$1`, user)).rows, [{ status: 'accepted' }])
    deepStrictEqual((await q('SELECT revision FROM learning_learner_profiles WHERE user_id=$1', user)).rows, [{ revision: 1 }])
    deepStrictEqual((await q('SELECT requested_generation=captured_generation AS settled, dispatch_id, attempts FROM learning_learner_profile_admission WHERE user_id=$1', user)).rows, [{ settled: true, dispatch_id: null, attempts: 0 }])
  },
  'regrade-rerun': async () => between(2, 3),
  // The stability check: three repeat calls (the killed one adopted or handed over), four judgments of the one episode.
  stability: async () => {
    deepStrictEqual(calls, 3)
    deepStrictEqual((await q(`SELECT e.replicate, e.status FROM learning_outcome_steering_evaluations e JOIN learning_episode_artifacts a USING (artifact_id)
      WHERE a.source_episode_key=$1 ORDER BY e.replicate`, [seeded.runs.conversation!])).rows, [0, 1, 2, 3].map((replicate) => ({ replicate, status: 'completed' })))
  },
  // An episode judgment: one call, one completed judgment with its quotes, the closure acknowledged, no lease left.
  episode: async () => {
    deepStrictEqual(calls, 1)
    const c = [seeded.runs.conversation!]
    deepStrictEqual((await q(`SELECT e.replicate, e.status, (SELECT count(*)::int FROM learning_outcome_steering_evidence v WHERE v.evaluation_id=e.evaluation_id) AS quotes
      FROM learning_outcome_steering_evaluations e JOIN learning_episode_artifacts a USING (artifact_id) WHERE a.source_episode_key=$1`, c)).rows, [{ replicate: 0, status: 'completed', quotes: 8 }])
    deepStrictEqual((await q(`SELECT requested_generation=captured_generation AS settled, dispatch_id FROM learning_episode_admission WHERE conversation_id=$1`, c)).rows, [{ settled: true, dispatch_id: null }])
  },
}
try {
  await checks[name!]!()
  process.exit(0)
} catch (error) {
  console.log(`failed ${(error as Error).message}`)
  process.exit(1)
}
