import { z } from 'zod'
import { metaDbQuery as defaultQuery, type MetaPgQueryFn } from '../db-metadata/_shared.js'
import { createLearningCoalescer } from './learning-archive-coordinator.js'
import { driveAttempt, pgLeaseStore, steeringAttemptKey, type LeaseStore } from './llm-attempt-lease.js'
import {
  DEFAULT_OUTCOME_EVALUATOR_CONFIG, OUTCOME_EVALUATOR_VERSION, abstainedJudgment, canonicalizeEpisode, outcomeSteeringPrompt, parseOutcomeSteeringJudgment, sha256, uuidFromHash,
  type OutcomeSteeringJudgment,
} from './outcome-steering.js'
import type { LearningEpisodeStore } from '../../services/learning-episode-store.js'

/**
 * Conversation episodes (docs/specs/memory-upgrade-plan.md, upgrade 5, first stage: capture and judge stability).
 *
 * A conversation that has been quiet for EPISODE_IDLE_GAP_MINUTES is closed. Each closure is admitted once through
 * the shared coalescer (lane 'episode', one pass at a time); its pass builds the episode's artifact and has it judged
 * once. A conversation that goes on and closes again is admitted again, and its longer artifact is judged in turn.
 */
export const episodeCoalescer = createLearningCoalescer('episode')
export const EPISODE_IDLE_GAP_MINUTES = 30
/** Only conversations whose newest message is this recent are admitted: history is not backfilled into judge calls. */
const EPISODE_LOOKBACK_DAYS = 7
/** Closures admitted per pass; the rest wait for the next one. */
const EPISODE_ADMIT_BATCH = 20

export const EpisodeAdmitResult = z.object({ admitted: z.number().int(), started: z.number().int() })

/** The one learner whose automatic paid work is on (the canonical archive has one owner), or null. */
export async function episodeOwner(q: MetaPgQueryFn = defaultQuery): Promise<string | null> {
  const owners = (await q<{ user_id: string }>(`SELECT user_id FROM learning_reactive_settings WHERE enabled AND config->>'assessmentEnabled'='true' LIMIT 2`)).rows
  return owners.length === 1 ? owners[0]!.user_id : null
}

/**
 * Admit every recent conversation that closed since it was last admitted. Call under the episode admission lock.
 * Idempotent: a closure's coalescer receipt is keyed by the owner, the conversation and its newest message's time, and the
 * conversation and closure are written on the row after it, so a pass that died between the two is finished by the
 * next one. A row that failed three passes is settled unjudged (its last_failure stays): nothing waits for a person,
 * and the conversation is admitted again if it goes on.
 */
export async function admitClosedConversations(userId: string, q: MetaPgQueryFn = defaultQuery): Promise<number> {
  await q(`UPDATE learning_episode_admission SET captured_generation=requested_generation, attempts=0, last_finished_at=now()
    WHERE user_id=$1 AND attempts>=3 AND dispatch_id IS NULL AND requested_generation>captured_generation`, [userId])
  const closed = (await q<{ conversation_id: string; closed_at: Date }>(`SELECT g.conversation_id, g.closed_at FROM (
      SELECT conversation_id, max(observed_at) AS closed_at FROM learning_semantic_index_messages
      WHERE current_canonical AND observed_at > now() - make_interval(days => $2::int) GROUP BY conversation_id) g
    WHERE g.closed_at < now() - make_interval(mins => $3::int)
      AND NOT EXISTS (SELECT 1 FROM learning_episode_admission a WHERE a.user_id=$1 AND a.conversation_id=g.conversation_id AND a.closed_at>=g.closed_at)
      AND NOT EXISTS (SELECT 1 FROM learning_cli_vector_e2e_runs f WHERE f.mastery_excluded AND f.session_id::text=g.conversation_id)
    ORDER BY g.closed_at LIMIT $4`, [userId, EPISODE_LOOKBACK_DAYS, EPISODE_IDLE_GAP_MINUTES, EPISODE_ADMIT_BATCH])).rows
  for (const { conversation_id: conversationId, closed_at: closedAt } of closed) {
    const sessionId = uuidFromHash(sha256({ episode: conversationId, userId }))
    await episodeCoalescer.markArchiveDirty(userId, sessionId, uuidFromHash(sha256({ episode: conversationId, userId, closedAt: closedAt.toISOString() })), q)
    await q('UPDATE learning_episode_admission SET conversation_id=$3, closed_at=$4 WHERE user_id=$1 AND session_id=$2', [userId, sessionId, conversationId, closedAt])
  }
  return closed.length
}

/**
 * The artifact of an admitted conversation as it stands now, stored once; null when the conversation is no longer
 * closed (the person went on: its next closure is admitted on its own).
 */
export async function buildEpisode(store: Pick<LearningEpisodeStore, 'conversationTurns' | 'saveArtifact'>, pass: { userId: string; sessionId: string }, q: MetaPgQueryFn = defaultQuery, now = Date.now()) {
  const row = (await q<{ conversation_id: string | null }>('SELECT conversation_id FROM learning_episode_admission WHERE user_id=$1 AND session_id=$2', [pass.userId, pass.sessionId])).rows[0]
  if (!row?.conversation_id) throw new Error(`Episode admission ${pass.sessionId} names no conversation yet`)
  const turns = await store.conversationTurns(row.conversation_id)
  const last = Math.max(...turns.map((turn) => Date.parse(turn.occurredAt)))
  if (!turns.length || now - last < EPISODE_IDLE_GAP_MINUTES * 60_000) return null
  const artifact = canonicalizeEpisode(pass.userId, row.conversation_id, turns)
  await store.saveArtifact(artifact)
  return artifact.artifactId
}

export const EpisodeJudgment = z.object({ evaluationId: z.string().uuid(), status: z.enum(['running', 'completed', 'abstained', 'failed']) })
type Llm = { callLLMWithStructuredOutput(input: Record<string, unknown>): Promise<unknown> }

/**
 * Judgment `replicate` of one episode, once. Reserved before the call, which runs under the shared attempt lease
 * (llm-attempt-lease.ts): a replay returns the recorded outcome, waits for a live owner, or adopts or finishes a dead
 * one's call. A call that fails, or that the lease refuses to repeat, is recorded 'failed': the episode is not judged
 * again until its conversation closes anew. An episode too short to judge is recorded abstained with no call.
 */
export async function judgeEpisode(store: Pick<LearningEpisodeStore, 'getArtifact' | 'texts' | 'reserveEvaluation' | 'completeEvaluation' | 'failEvaluation' | 'getEvaluation'>,
  llm: Llm, input: { artifactId: string; replicate: number }, leases: LeaseStore = pgLeaseStore(), config = DEFAULT_OUTCOME_EVALUATOR_CONFIG): Promise<z.infer<typeof EpisodeJudgment>> {
  const artifact = await store.getArtifact(input.artifactId)
  if (!artifact) throw new Error(`Episode artifact ${input.artifactId} does not exist`)
  const { fresh, evaluation } = await store.reserveEvaluation(artifact.artifactId, config, input.replicate)
  const { evaluationId } = evaluation
  const stored = async () => (await store.getEvaluation(evaluationId))!
  if (evaluation.status !== 'running') return { evaluationId, status: evaluation.status }
  if (!artifact.judgeable) {
    await store.completeEvaluation(evaluationId, abstainedJudgment())
    return { evaluationId, status: (await stored()).status }
  }
  const texts = await store.texts(artifact)
  const outcome = await driveAttempt<OutcomeSteeringJudgment | { error: string }>(leases, {
    key: steeringAttemptKey(evaluationId), backend: config.backend, fresh, reservedAt: new Date(evaluation.startedAt),
    settled: async () => (await stored()).status !== 'running',
    work: async (durable) => {
      try {
        return await llm.callLLMWithStructuredOutput({
          label: `Episode steering judgment ${evaluationId}`, prompt: outcomeSteeringPrompt(artifact, texts),
          parseFn: (raw: unknown) => parseOutcomeSteeringJudgment(raw, artifact, texts),
          callOptions: { ...config, timeout: 240, durable }, maxParseRetries: 1,
        }) as OutcomeSteeringJudgment
      } catch (error) {
        return { error: `${OUTCOME_EVALUATOR_VERSION} call failed: ${String((error as { message?: unknown })?.message ?? error).slice(0, 300)}` }
      }
    },
    record: (value) => 'error' in value ? store.failEvaluation(evaluationId, value.error) : store.completeEvaluation(evaluationId, value),
  })
  if (outcome.kind === 'refused') await store.failEvaluation(evaluationId, `Reserved and never recorded; not repeated: ${outcome.reason}`)
  return { evaluationId, status: (await stored()).status }
}
