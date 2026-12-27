import { describe, expect, test } from 'bun:test'
import { metaDbQuery as q } from '../db-metadata/_shared.js'
import { finishUserDataPurge, freezeUserDataPurge, purgeUserAssessments, purgeUserLiveData, stopUserGrading } from './learning-user-data-purge.js'

describe.skipIf(!process.env.TEST_DATABASE_URL)('user data purge', () => {
  const RUN = `user-purge-test-${process.pid}-${Date.now()}`
  const seed = async (userId: string) => {
    const runId = crypto.randomUUID()
    await q(`INSERT INTO learning_live_feedback_turns(user_id,session_id,turn_id,message,foundation_first,catalog_version) VALUES($1,'s',gen_random_uuid(),'m',true,'v')`, [userId])
    await q(`INSERT INTO learning_feedback_traces(id,user_id,session_id,turn_id,phase,payload) VALUES($1,$2,'s',gen_random_uuid(),'injection','{}'::jsonb)`, [crypto.randomUUID(), userId])
    await q(`INSERT INTO learning_concept_assessment_runs(run_id,user_id,request_id,concept_id,node_version,input_hash,snapshot) VALUES($1,$2,$1,'c','v','h','{}'::jsonb)`, [runId, userId])
    await q(`INSERT INTO learning_concept_assessment_receipts(run_id,receipt,completed_at) VALUES($1,'{"status":"completed"}'::jsonb,now())`, [runId])
    await q(`INSERT INTO learning_concept_assessment_cache(user_id,concept_id,node_version,input_hash,run_id,assessment) VALUES($1,'c','v','h',$2,'{}'::jsonb)`, [userId, runId])
    return runId
  }
  const left = async (userId: string) => (await q<{ n: string }>(`SELECT (SELECT count(*) FROM learning_live_feedback_turns WHERE user_id=$1)
    + (SELECT count(*) FROM learning_feedback_traces WHERE user_id=$1) + (SELECT count(*) FROM learning_concept_assessment_cache WHERE user_id=$1)
    + (SELECT count(*) FROM learning_concept_assessment_runs WHERE user_id=$1)
    + (SELECT count(*) FROM learning_concept_assessment_receipts r JOIN learning_concept_assessment_runs USING(run_id) WHERE user_id=$1) AS n`, [userId])).rows[0]!.n

  test('removes one person\'s turns, traces, scores and grading history, nobody else\'s, and records each row once', async () => {
    const leaver = `${RUN}-leaver`, stays = `${RUN}-stays`
    await seed(leaver)
    const kept = await seed(stays)
    const purgeId = await freezeUserDataPurge(leaver, 'admin')
    expect(await freezeUserDataPurge(leaver, 'admin')).toBe(purgeId)

    // Every step twice, as a run recovered after a crash repeats the step caught in flight.
    for (const step of [purgeUserLiveData, purgeUserLiveData, stopUserGrading, stopUserGrading, purgeUserAssessments, purgeUserAssessments]) await step(purgeId)
    const done = await finishUserDataPurge(purgeId)

    expect(done).toMatchObject({ status: 'completed', userId: leaver, counts: { liveTurns: 1, feedbackTraces: 1, scores: 1, receipts: 1, runs: 1 } })
    expect(await left(leaver)).toBe('0')
    expect(await left(stays)).toBe('5')
    // The other person's history stays immutable, and a completed purge unlocks nothing.
    await expect(q('DELETE FROM learning_concept_assessment_runs WHERE run_id=$1', [kept])).rejects.toThrow('immutable')
    expect(await purgeUserAssessments(purgeId)).toEqual({})
    expect(await freezeUserDataPurge(leaver, 'admin')).not.toBe(purgeId)
  })
})
