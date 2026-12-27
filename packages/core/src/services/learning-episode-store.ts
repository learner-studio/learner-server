import { sql, type Kysely } from 'kysely'

import type { DB } from '../db/db.types.js'
import {
  EPISODE_GROUPING_VERSION,
  EpisodeArtifactSchema,
  OUTCOME_EVALUATOR_VERSION,
  OutcomeSteeringJudgmentSchema,
  type EpisodeArtifact,
  type EpisodeTurn,
  type OutcomeEvaluatorConfig,
  type OutcomeSteeringJudgment,
  sha256,
  uuidFromHash,
} from '../lib/learning/outcome-steering.js'

type EvaluationStatus = 'running' | 'completed' | 'abstained' | 'failed'
// Result keys arrive camelCased (the connection's CamelCasePlugin).
type EvaluationRow = {
  evaluationId: string; artifactId: string; evaluatorVersion: string; backend: string; model: string; effort: string; replicate: number
  status: EvaluationStatus; rawJudgment: unknown; error: string | null; startedAt: Date; completedAt: Date | null
}
const EVALUATION_COLUMNS = sql.raw('e.evaluation_id, e.artifact_id, e.evaluator_version, e.backend, e.model, e.effort, e.replicate, e.status, e.raw_judgment, e.error, e.started_at, e.completed_at')
const record = ({ rawJudgment, startedAt, completedAt, ...row }: EvaluationRow) => ({
  ...row, judgment: rawJudgment ? OutcomeSteeringJudgmentSchema.parse(rawJudgment) : null, startedAt: startedAt.toISOString(), completedAt: completedAt?.toISOString() ?? null,
})
export type OutcomeEvaluationRecord = ReturnType<typeof record>

/** Episode artifacts (references to immutable messages) and the steering judgments of them. Every write is insert-once. */
export class LearningEpisodeStore {
  constructor(private readonly kysely: Kysely<DB>) {}

  /** A conversation's messages that carry text, as references. */
  async conversationTurns(conversationId: string): Promise<EpisodeTurn[]> {
    const result = await sql<{ messageId: string; role: 'user' | 'assistant'; observedAt: Date; sourceSha256: string }>`
      SELECT message_id, role, observed_at, source_sha256 FROM learning_semantic_index_messages
       WHERE conversation_id = ${conversationId} AND current_canonical AND source_text <> ''
    `.execute(this.kysely)
    return result.rows.map((row) => ({ refId: row.messageId, role: row.role, occurredAt: row.observedAt.toISOString(), sha256: row.sourceSha256 }))
  }

  /** The text of an episode's messages, by message id: what the judge's prompt is rebuilt from. */
  async texts(artifact: EpisodeArtifact): Promise<Map<string, string>> {
    const result = await sql<{ messageId: string; sourceText: string }>`
      SELECT message_id, source_text FROM learning_semantic_index_messages WHERE message_id = ANY(${artifact.turns.map((turn) => turn.refId)}::text[])
    `.execute(this.kysely)
    return new Map(result.rows.map((row) => [row.messageId, row.sourceText]))
  }

  async saveArtifact(artifact: EpisodeArtifact): Promise<void> {
    const parsed = EpisodeArtifactSchema.parse(artifact)
    await sql`
      INSERT INTO learning_episode_artifacts (artifact_id, user_id, source_episode_key, source_fingerprint, grouping_version, artifact, started_at, ended_at)
      VALUES (${parsed.artifactId}::uuid, ${parsed.userId}, ${parsed.sourceEpisodeKey}, ${parsed.sourceFingerprint}, ${parsed.groupingVersion},
        ${JSON.stringify(parsed)}::text::jsonb, ${parsed.startedAt}::timestamptz, ${parsed.endedAt}::timestamptz)
      ON CONFLICT (source_fingerprint) DO NOTHING
    `.execute(this.kysely)
  }

  async getArtifact(artifactId: string): Promise<EpisodeArtifact | undefined> {
    const result = await sql<{ artifact: unknown }>`
      SELECT artifact FROM learning_episode_artifacts WHERE artifact_id = ${artifactId}::uuid AND grouping_version = ${EPISODE_GROUPING_VERSION}
    `.execute(this.kysely)
    return result.rows[0] ? EpisodeArtifactSchema.parse(result.rows[0].artifact) : undefined
  }

  /** Reserve judgment `replicate` of an episode by one judge, once: `fresh` only for the call that wrote the row. */
  async reserveEvaluation(artifactId: string, config: OutcomeEvaluatorConfig, replicate: number): Promise<{ fresh: boolean; evaluation: OutcomeEvaluationRecord }> {
    const configHash = sha256(config)
    const evaluationId = uuidFromHash(sha256({ artifactId, evaluatorVersion: OUTCOME_EVALUATOR_VERSION, configHash, replicate }))
    const inserted = await sql`
      INSERT INTO learning_outcome_steering_evaluations (evaluation_id, artifact_id, evaluator_version, config_hash, backend, model, effort, replicate, status)
      VALUES (${evaluationId}::uuid, ${artifactId}::uuid, ${OUTCOME_EVALUATOR_VERSION}, ${configHash}, ${config.backend}, ${config.model}, ${config.effort}, ${replicate}, 'running')
      ON CONFLICT DO NOTHING RETURNING evaluation_id
    `.execute(this.kysely)
    return { fresh: inserted.rows.length > 0, evaluation: (await this.getEvaluation(evaluationId))! }
  }

  /** Record a reserved judgment's outcome, once: a second writer changes nothing. */
  async completeEvaluation(evaluationId: string, judgment: OutcomeSteeringJudgment): Promise<void> {
    const parsed = OutcomeSteeringJudgmentSchema.parse(judgment)
    await this.kysely.transaction().execute(async (trx) => {
      const updated = await sql`
        UPDATE learning_outcome_steering_evaluations
           SET status = ${parsed.overallStatus === 'abstained' ? 'abstained' : 'completed'}, raw_judgment = ${JSON.stringify(parsed)}::text::jsonb, completed_at = NOW(), updated_at = NOW()
         WHERE evaluation_id = ${evaluationId}::uuid AND status = 'running' RETURNING evaluation_id
      `.execute(trx)
      if (!updated.rows.length) return
      for (const dimension of parsed.dimensions) {
        await sql`
          INSERT INTO learning_outcome_steering_dimensions (evaluation_id, dimension, status, estimate, confidence, rationale)
          VALUES (${evaluationId}::uuid, ${dimension.dimension}, ${dimension.status}, ${dimension.estimate}, ${dimension.confidence}, ${dimension.rationale})
        `.execute(trx)
        for (const { ref, quote } of dimension.evidence) {
          await sql`
            INSERT INTO learning_outcome_steering_evidence (evaluation_id, dimension, ref_id, quote) VALUES (${evaluationId}::uuid, ${dimension.dimension}, ${ref}, ${quote})
          `.execute(trx)
        }
      }
    })
  }

  async failEvaluation(evaluationId: string, error: string): Promise<void> {
    await sql`
      UPDATE learning_outcome_steering_evaluations SET status = 'failed', error = ${error}, completed_at = NOW(), updated_at = NOW()
       WHERE evaluation_id = ${evaluationId}::uuid AND status = 'running'
    `.execute(this.kysely)
  }

  async getEvaluation(evaluationId: string): Promise<OutcomeEvaluationRecord | undefined> {
    const result = await sql<EvaluationRow>`SELECT ${EVALUATION_COLUMNS} FROM learning_outcome_steering_evaluations e WHERE e.evaluation_id = ${evaluationId}::uuid`.execute(this.kysely)
    return result.rows[0] && record(result.rows[0])
  }

  /** A learner's judgments with their episodes, newest first. Replicates above 0 are the stability check's, not readings. */
  async listEvaluations(userId: string, limit: number, sourceEpisodeKey?: string): Promise<Array<OutcomeEvaluationRecord & { artifact: EpisodeArtifact }>> {
    const result = await sql<EvaluationRow & { artifact: unknown }>`
      SELECT ${EVALUATION_COLUMNS}, a.artifact
        FROM learning_outcome_steering_evaluations e JOIN learning_episode_artifacts a ON a.artifact_id = e.artifact_id
       WHERE a.user_id = ${userId} AND (${sourceEpisodeKey ?? null}::text IS NULL OR a.source_episode_key = ${sourceEpisodeKey ?? null})
       ORDER BY e.started_at DESC, e.replicate LIMIT ${limit}
    `.execute(this.kysely)
    return result.rows.map(({ artifact, ...row }) => ({ ...record(row), artifact: EpisodeArtifactSchema.parse(artifact) }))
  }
}
