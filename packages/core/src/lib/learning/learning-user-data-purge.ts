import { randomUUID } from 'node:crypto'
import { metaDbQuery as q, metaDbWithClient, type MetaPgClient } from '../db-metadata/_shared.js'
import { preserveServedBeforePurge } from './learning-curriculum-purge.js'

/**
 * Purging one person's learning data: their live turns and hook traces, the live grading state that points at
 * their sessions, and every grading record made for them. Modeled on the curriculum purge: idempotent steps
 * over a purge record, each one transaction, so a durable workflow resumes it after a crash. Assessment
 * history is immutable everywhere else; the trigger lets a DELETE through only inside `inPurge`, and only
 * for a run of the purge's user (migration 0059).
 *
 * Not covered: the account itself (user, sessions, keys, devices), and the transcript archive and what is
 * indexed from it, which carry no owner (docs/specs/memory-upgrade-plan.md, upgrade 6).
 */
export type UserDataPurge = {
  purgeId: string; userId: string; status: 'frozen' | 'completed'
  counts: Record<string, number>; requestedBy: string; createdAt: string; completedAt: string | null
}

/** Tables holding a person's rows under `user_id` with nothing else pointing at them. A new per-user table (learner profiles, episodes) is added here. */
export const USER_KEYED_TABLES = { liveTurns: 'learning_live_feedback_turns', feedbackTraces: 'learning_feedback_traces',
  // An episode's artifact takes its steering judgments, their quotes and its stability-panel item with it (cascade).
  episodes: 'learning_episode_artifacts', episodeAdmissions: 'learning_episode_admission', episodeNotifications: 'learning_episode_notifications',
  topicCandidates: 'learning_topic_candidates',
  profiles: 'learning_learner_profiles', profileCalls: 'learning_learner_profile_calls', profileAdmissions: 'learning_learner_profile_admission', profileNotifications: 'learning_learner_profile_notifications' } as const

/** Open a purge of the user's data. An open purge of the same user is reused, so a retried request resumes it. */
export async function freezeUserDataPurge(userId: string, requestedBy: string): Promise<string> {
  // One statement: the new row, or the open purge the insert conflicted with.
  return (await q<{ purge_id: string }>(`WITH opened AS (INSERT INTO learning_user_data_purges(purge_id,user_id,requested_by) VALUES($1,$2,$3)
      ON CONFLICT (user_id) WHERE status='frozen' DO NOTHING RETURNING purge_id)
    SELECT purge_id FROM opened UNION ALL SELECT purge_id FROM learning_user_data_purges WHERE user_id=$2 AND status='frozen' LIMIT 1`,
    [randomUUID(), userId, requestedBy])).rows[0]!.purge_id
}

const del = async (client: MetaPgClient, sql: string) => (await client.query(sql)).rowCount

/**
 * One transaction in which the purge's user's rows may be deleted from immutable history. `fn` gets the user as
 * a SQL expression. The counts are added to the record with the deletes, so a step run again after a crash
 * adds zero: the record says what was removed, once.
 */
async function inPurge(purgeId: string, fn: (client: MetaPgClient, user: string) => Promise<Record<string, number>>) {
  return metaDbWithClient(async (client) => {
    await client.query('BEGIN')
    try {
      const open = (await client.query("SELECT 1 FROM learning_user_data_purges WHERE purge_id=$1 AND status='frozen' FOR UPDATE", [purgeId])).rowCount
      const counts = open ? await (async () => {
        await client.query("SELECT set_config('learner.user_data_purge',$1,true)", [purgeId])
        return fn(client, `(SELECT user_id FROM learning_user_data_purges WHERE purge_id='${purgeId}'::uuid)`)
      })() : {}
      await client.query(`UPDATE learning_user_data_purges p SET counts=(SELECT COALESCE(jsonb_object_agg(k,n),'{}'::jsonb) FROM (
          SELECT k,sum(v::bigint) AS n FROM (SELECT * FROM jsonb_each_text(p.counts) UNION ALL SELECT * FROM jsonb_each_text($2::text::jsonb)) e(k,v) GROUP BY k) s)
        WHERE purge_id=$1`, [purgeId, JSON.stringify(counts)])
      await client.query('COMMIT')
      return counts
    } catch (error) { await client.query('ROLLBACK'); throw error }
  })
}

/** Delete the person's live turns and hook traces (and every other table in USER_KEYED_TABLES). */
export async function purgeUserLiveData(purgeId: string) {
  return inPurge(purgeId, async (client, user) => {
    const counts: Record<string, number> = {}
    for (const [name, table] of Object.entries(USER_KEYED_TABLES)) counts[name] = await del(client, `DELETE FROM ${table} WHERE user_id=${user}`)
    return counts
  })
}

/** Stop live grading from touching the person's sessions and drop their scores. Call under the reactive routing and admission locks. */
export async function stopUserGrading(purgeId: string) {
  return inPurge(purgeId, async (client, user) => {
    // The grading health check must not read the purge as a stall (see preserveServedBeforePurge).
    await client.query(preserveServedBeforePurge(`(SELECT concept_id FROM learning_reactive_targets WHERE user_id=${user}
      UNION SELECT concept_id FROM learning_concept_assessment_runs WHERE user_id=${user})`))
    return {
      reactiveNotifications: await del(client, `DELETE FROM learning_reactive_notifications WHERE user_id=${user}`),
      reactiveAdmissions: await del(client, `DELETE FROM learning_reactive_admission WHERE user_id=${user}`),
      reactiveTargets: await del(client, `DELETE FROM learning_reactive_targets WHERE user_id=${user}`),
      activeSelections: await del(client, `DELETE FROM learning_concept_assessment_active WHERE user_id=${user}`),
      scores: await del(client, `DELETE FROM learning_concept_assessment_cache WHERE user_id=${user}`),
    }
  })
}

/** Delete every grading record made for the person, in foreign-key order. */
export async function purgeUserAssessments(purgeId: string) {
  return inPurge(purgeId, async (client, user) => {
    const runs = `SELECT run_id FROM learning_concept_assessment_runs WHERE user_id=${user}`
    const passes = `SELECT run_id FROM learning_vector_turn_experiments WHERE user_id=${user}`
    return {
      notificationFeedback: await del(client, `DELETE FROM learning_notification_feedback WHERE run_id IN (${runs})`),
      turnAssessments: await del(client, `DELETE FROM learning_vector_turn_assessments WHERE run_id IN (${runs}) OR experiment_id IN (${passes})`),
      vectorPasses: await del(client, `DELETE FROM learning_vector_turn_experiments WHERE user_id=${user}`),
      promptExports: await del(client, `DELETE FROM learning_consolidator_prompt_exports WHERE assessment_run_id IN (${runs})`),
      driftRegrades: await del(client, `DELETE FROM learning_drift_panel_regrades WHERE user_id=${user}`),
      driftItems: await del(client, `DELETE FROM learning_drift_panel_items WHERE user_id=${user}`),
      driftPanels: await del(client, `DELETE FROM learning_drift_panels WHERE user_id=${user}`),
      receipts: await del(client, `DELETE FROM learning_concept_assessment_receipts WHERE run_id IN (${runs})`),
      attempts: await del(client, `DELETE FROM learning_concept_assessment_attempts WHERE run_id IN (${runs})`),
      runs: await del(client, `DELETE FROM learning_concept_assessment_runs WHERE user_id=${user}`),
      settledAdmissionArchive: await del(client, `DELETE FROM learning_reactive_admission_settled_20261021 WHERE user_id=${user}`),
    }
  })
}

export async function finishUserDataPurge(purgeId: string): Promise<UserDataPurge> {
  await q("UPDATE learning_user_data_purges SET status='completed',completed_at=now() WHERE purge_id=$1 AND status='frozen'", [purgeId])
  return getUserDataPurge(purgeId)
}

export async function getUserDataPurge(purgeId: string): Promise<UserDataPurge> {
  const row = (await q<{ purge_id: string; user_id: string; status: UserDataPurge['status']; counts: Record<string, number>; requested_by: string; created_at: Date; completed_at: Date | null }>(
    'SELECT * FROM learning_user_data_purges WHERE purge_id=$1', [purgeId])).rows[0]
  if (!row) throw new Error(`No such user data purge: ${purgeId}`)
  return { purgeId: row.purge_id, userId: row.user_id, status: row.status, counts: row.counts, requestedBy: row.requested_by,
    createdAt: row.created_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null }
}
