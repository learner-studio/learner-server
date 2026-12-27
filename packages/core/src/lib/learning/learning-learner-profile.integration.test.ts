import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { bindDatabase, createDatabase } from '../../db/handle.js'
import { ownTestDatabaseUrl } from '../../db/own-test-database.js'
import { metaDbQuery as q } from '../db-metadata/_shared.js'
import { PROFILE_SESSION, collectProfileInputs, profileCoalescer, publishProfile, writeProfile } from './learning-learner-profile.js'

// The profile's database rules: the lane admits a learner once a day, identical inputs are called and published once.
const url = await ownTestDatabaseUrl('profile')
if (url) bindDatabase(createDatabase(url, { max: 2, applicationName: 'learner-test-profile' }))
describe.skipIf(!url)('learner profile (learner_profile_test_<checkout>)', () => {
  const learner = async () => {
    const userId = `profile-${randomUUID()}`
    const runId = randomUUID()
    await q(`INSERT INTO learning_concept_assessment_runs(run_id,user_id,request_id,concept_id,node_version,input_hash,snapshot) VALUES($1,$2,$1,'c-loops','v',$1,'{}')`, [runId, userId])
    await q(`INSERT INTO learning_concept_assessment_cache(user_id,concept_id,node_version,input_hash,run_id,assessment) VALUES($1,'c-loops','v',$2,$2,$3::text::jsonb)`,
      [userId, runId, JSON.stringify({ understandingPercent: 80, confidence: 'medium', gaps: [] })])
    return userId
  }
  const model = (answer: unknown) => {
    const prompts: string[] = []
    return { prompts, llm: { callLLMWithStructuredOutput: async ({ prompt, parseFn }: { prompt: string; parseFn: (v: unknown) => unknown }) => { prompts.push(prompt); return parseFn(JSON.stringify(answer)) } } }
  }

  test('a dirty learner is admitted once, then not again until a day after the pass finished', async () => {
    const userId = await learner()
    const dispatch = () => profileCoalescer.dispatchArchiveSessions(async () => randomUUID())
    const mine = `SELECT dispatch_id, run_id FROM learning_learner_profile_admission WHERE user_id=$1`
    await profileCoalescer.markArchiveDirty(userId, PROFILE_SESSION, randomUUID())
    expect(await dispatch()).toEqual({ started: 1 })
    const { dispatch_id: dispatchId, run_id: runId } = (await q<{ dispatch_id: string; run_id: string }>(mine, [userId])).rows[0]!
    await profileCoalescer.settleArchivePass(await profileCoalescer.claimArchivePass({ userId, sessionId: PROFILE_SESSION, dispatchId, runId }))
    await profileCoalescer.markArchiveDirty(userId, PROFILE_SESSION, randomUUID())
    expect(await dispatch()).toEqual({ started: 0 })
    await q(`UPDATE learning_learner_profile_admission SET last_finished_at=now()-interval '25 hours' WHERE user_id=$1`, [userId])
    expect(await dispatch()).toEqual({ started: 1 })
    await q('DELETE FROM learning_learner_profile_admission WHERE user_id=$1', [userId])
  })

  test('one call and one revision per inputs; unchanged inputs skip; a rejected answer publishes nothing and is not asked again', async () => {
    const userId = await learner()
    const collected = await collectProfileInputs(userId, new Map([['c-loops', 'Loops']]))
    expect(collected).toMatchObject({ skip: false, inputs: { strongest: [{ conceptId: 'c-loops', title: 'Loops', percent: 80 }] } })
    const good = model({ sentences: [{ text: 'Strong on loops.', cites: ['c-loops'] }] })
    expect(await writeProfile(good.llm as never, collected)).toEqual({ status: 'accepted' })
    expect(await writeProfile(good.llm as never, collected)).toEqual({ status: 'accepted' })
    expect(good.prompts).toHaveLength(1)
    expect(await publishProfile(collected)).toEqual({ status: 'published', revision: 1 })
    expect(await publishProfile(collected)).toEqual({ status: 'unchanged', revision: 1 })
    expect((await q('SELECT revision, evidence_ids, profile FROM learning_learner_profiles WHERE user_id=$1', [userId])).rows)
      .toEqual([{ revision: 1, evidence_ids: ['c-loops'], profile: { sentences: [{ text: 'Strong on loops.', cites: ['c-loops'] }] } }])
    expect((await collectProfileInputs(userId, new Map([['c-loops', 'Loops']]))).skip).toBe(true)
    await expect(q('UPDATE learning_learner_profiles SET revision=2 WHERE user_id=$1', [userId])).rejects.toThrow(/append-only/)

    await q(`UPDATE learning_concept_assessment_cache SET assessment=jsonb_set(assessment,'{understandingPercent}','60') WHERE user_id=$1`, [userId])
    const changed = await collectProfileInputs(userId, new Map())
    expect(changed.skip).toBe(false)
    const bad = model({ sentences: [{ text: 'Strong on recursion.', cites: ['c-recursion'] }] })
    expect(await writeProfile(bad.llm as never, changed)).toEqual({ status: 'rejected' })
    expect(await writeProfile(bad.llm as never, changed)).toEqual({ status: 'rejected' })
    expect(bad.prompts).toHaveLength(1)
    expect(await publishProfile(changed)).toEqual({ status: 'rejected', revision: 1 })
  })
})
