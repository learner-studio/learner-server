import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { DB } from '@learner/core/db/db.types.js'
import { LearningExposureObservation } from '@learner/core/lib/learning/learning-exposure-schemas.js'
import { archivePlaygroundTurn } from '@learner/core/lib/learning/learning-playground-archive.js'
import { canonicalSemanticMessage } from '@learner/core/lib/learning/learning-semantic-index.js'
import { LearningExposureService } from '@learner/core/services/learning-exposure-service.js'
import { LearningLosslessArchiveService } from '@learner/core/services/learning-lossless-archive-service.js'

/**
 * One synthetic conversation as indexing leaves it: canonical message rows (archive version and exposure observation
 * behind each), `turns` exchanges one minute apart, the last one `closedMinutesAgo`. Returns the conversation id.
 */
export async function seedConversation(kysely: Kysely<DB>, userId: string, turns: number, closedMinutesAgo: number) {
  const archive = new LearningLosslessArchiveService(kysely), exposure = new LearningExposureService(kysely)
  const conversationId = randomUUID()
  for (let i = 0; i < turns; i++) {
    const receivedAt = new Date(Date.now() - (closedMinutesAgo + turns - 1 - i) * 60_000).toISOString()
    const turn = await archivePlaygroundTurn(archive, exposure, { requestId: randomUUID(), conversationId, userId, provider: 'codex',
      message: `Synthetic request ${i} of ${conversationId}: keep the change small and run the tests.`, response: `Synthetic reply ${i}: done, the tests pass.`, receivedAt })
    for (const id of turn.observationIds) {
      const raw = (await sql<{ payload: unknown }>`SELECT payload FROM learning_exposure_observations WHERE observation_id=${id}::uuid`.execute(kysely)).rows[0]!
      const observation = LearningExposureObservation.parse(raw.payload), m = canonicalSemanticMessage(observation, turn.rawVersionId)
      await sql`INSERT INTO learning_semantic_index_messages(message_id,observation_id,logical_message_key,raw_version_id,conversation_id,role,observed_at,payload,source_text,source_sha256,parts,media_count,status)
        VALUES(${m.messageId},${m.observationId}::uuid,${m.logicalMessageKey},${m.rawVersionId}::uuid,${m.conversationId},${m.role},${m.observedAt}::timestamptz,${JSON.stringify(observation)}::text::jsonb,
          ${m.text},${m.sourceSha256},${JSON.stringify(m.parts)}::text::jsonb,0,'indexed')`.execute(kysely)
    }
  }
  return conversationId
}

/** A judge's answer for an episode whose first turn (m1) holds `quote`: every dimension judged on it, the note citing it. */
export const steeringAnswer = (quote: string, estimate = 0.6) => JSON.stringify({
  evaluatorVersion: 'outcome-steering-v2', overallStatus: 'judged',
  note: { attempted: { text: 'A small change.', refs: ['m1'] }, ended: { text: 'The tests passed.', refs: ['m2'] }, observation: { text: 'Constraints were stated up front.', refs: ['m1'] } },
  dimensions: ['outcome_framing', 'constraint_precision_persistence', 'decomposition_delegation', 'context_correction', 'feedback_efficiency_convergence', 'verification_quality',
    'model_effort_tool_calibration', 'recovery_after_failure', 'cross_domain_transfer'].map((dimension) => dimension === 'cross_domain_transfer'
    ? { dimension, status: 'abstained', estimate: null, confidence: 0.9, rationale: 'One domain only.', evidence: [] }
    : { dimension, status: 'judged', estimate, confidence: 0.7, rationale: 'The request names its constraints.', evidence: [{ ref: 'm1', quote }] }),
})
