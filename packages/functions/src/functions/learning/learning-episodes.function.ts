import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { ArchiveClaimInput, ArchiveDispatchOutput, ArchiveEmpty, ArchivePass } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import {
  EpisodeAdmitResult, EpisodeJudgment, SteeringPanel, SteeringStability, admitClosedConversations, buildEpisode, episodeCoalescer, episodeOwner, judgeEpisode,
  planSteeringStability, selectSteeringPanel, steeringStability,
} from '@learner/core/lib/learning/learning-episodes.js'
import { learningAdmissionPaused } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { EpisodeArtifactSchema, OutcomeSteeringJudgmentSchema } from '@learner/core/lib/learning/outcome-steering.js'
import { isTerminalStatus } from '@learner/core/lib/workflow/workflow-runs.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { assertLearningLocalMvpEnabled, learningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'

/**
 * Conversation episodes and their steering judgments (docs/specs/memory-upgrade-plan.md, upgrade 5): the steps of
 * learningEpisodeAnalysisWorkflow, the admission that starts it, and the read of what it stored. Outputs carry ids,
 * statuses and numbers; the audit read returns judgments and their quotes to an admin only.
 */
export const admitLearningEpisodesStep = pikkuSessionlessFunc({
  title: 'Admit conversations closed by an idle gap, and start the next episode pass', input: ArchiveEmpty, output: EpisodeAdmitResult,
  func: async ({ locks }, _data, { rpc }) => {
    if (learningAdmissionPaused() || !learningLocalMvpEnabled()) return { admitted: 0, started: 0 }
    return locks.withLock('learning-episodes', 'admission', async () => {
      const userId = await episodeOwner()
      if (!userId) return { admitted: 0, started: 0 }
      const admitted = await admitClosedConversations(userId)
      const { started } = await episodeCoalescer.dispatchArchiveSessions(async (data) =>
        (await rpc.startWorkflow('learningEpisodeAnalysisWorkflow', data, { wire: { type: 'scheduled', pikkuUserId: data.userId } })).runId)
      return { admitted, started }
    })
  },
})

export const claimLearningEpisodePassStep = pikkuSessionlessFunc({
  title: 'Claim the admitted closure of one conversation', input: ArchiveClaimInput, output: ArchivePass,
  func: async ({ locks }, data) => locks.withLock('learning-episodes', 'admission', () => episodeCoalescer.claimArchivePass(data)),
})

export const EpisodeBuilt = z.object({ artifactId: z.string().uuid().nullable() })
export const buildLearningEpisodeStep = pikkuSessionlessFunc({
  title: 'Build the episode from the conversation\'s immutable messages (references, not text)', input: ArchivePass, output: EpisodeBuilt,
  func: async ({ learningEpisodeStore }, data) => ({ artifactId: await buildEpisode(learningEpisodeStore, data) }),
})

export const EpisodeJudgeInput = z.object({ artifactId: z.string().uuid(), replicate: z.number().int().min(0) })
export const judgeLearningEpisodeStep = pikkuSessionlessFunc({
  title: 'Judge one episode\'s steering once (reserved first: a replay never judges twice)', input: EpisodeJudgeInput, output: EpisodeJudgment,
  func: async ({ learningEpisodeStore, llmService }, data) => {
    assertLearningLocalMvpEnabled()
    return judgeEpisode(learningEpisodeStore, llmService, data)
  },
})

export const settleLearningEpisodePassStep = pikkuSessionlessFunc({
  title: 'Acknowledge the analysed closure', input: ArchivePass, output: ArchiveDispatchOutput,
  func: async ({ locks }, data) => locks.withLock('learning-episodes', 'admission', () => episodeCoalescer.settleArchivePass(data)),
})

export const GetOutcomeSteeringEvaluationsInput = z.object({
  sourceEpisodeKey: z.string().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(200).default(50),
})
export const GetOutcomeSteeringEvaluationsOutput = z.object({
  evaluations: z.array(z.object({
    evaluationId: z.string().uuid(), artifactId: z.string().uuid(), evaluatorVersion: z.string(), backend: z.string(), model: z.string(), effort: z.string(),
    replicate: z.number().int(), status: EpisodeJudgment.shape.status, judgment: OutcomeSteeringJudgmentSchema.nullable(), error: z.string().nullable(),
    startedAt: z.string().datetime(), completedAt: z.string().datetime().nullable(), artifact: EpisodeArtifactSchema,
  })),
})
export const getOutcomeSteeringEvaluations = pikkuFunc({
  title: 'Audit the signed-in learner\'s episodes and steering judgments',
  description: 'Stored episode artifacts (message references) and judgments with their quotes and three-line note. Calls no model.',
  expose: true, readonly: true, scopes: ['admin'],
  input: GetOutcomeSteeringEvaluationsInput, output: GetOutcomeSteeringEvaluationsOutput,
  func: async ({ learningEpisodeStore }, input, { session }) => {
    assertLearningLocalMvpEnabled()
    return { evaluations: await learningEpisodeStore.listEvaluations(session.userId, input.limit, input.sourceEpisodeKey) }
  },
})

/** The stability check of the steering judge on the learner's fixed panel (learning-episodes.ts, "The stability check"). */
export const SteeringStabilityInput = z.object({ userId: z.string().min(1) })
export const SteeringStabilityPlan = z.object({ items: z.array(EpisodeJudgeInput) })
export const planSteeringStabilityStep = pikkuSessionlessFunc({
  title: 'List the repeat judgments of the learner\'s fixed steering panel', input: SteeringStabilityInput, output: SteeringStabilityPlan,
  func: async (_services, { userId }) => ({ items: await planSteeringStability(userId) }),
})

export const summarizeSteeringStabilityStep = pikkuSessionlessFunc({
  title: 'Pool the panel\'s repeat judgments per steering dimension', input: SteeringStabilityInput, output: SteeringStability,
  func: async (_services, { userId }) => steeringStability(userId),
})

export const SteeringStabilityRun = z.object({ workflowRunId: z.string().nullable(), existing: z.boolean(), panel: SteeringPanel })
export const runSteeringStabilityCheck = pikkuFunc({
  title: 'Choose the signed-in learner\'s steering panel (once) and start its repeat judgments, unless a run is live',
  expose: true, scopes: ['admin'], input: ArchiveEmpty, output: SteeringStabilityRun,
  func: async ({ locks }, _data, { session, rpc }) => {
    assertLearningLocalMvpEnabled()
    return locks.withLock('learning-episodes', 'stability', async () => {
      const panel = await selectSteeringPanel(session.userId)
      if (!panel.size) return { workflowRunId: null, existing: false, panel }
      const runs = (await metaDbQuery<{ workflow_run_id: string; status: string }>(`SELECT workflow_run_id, status FROM workflow_runs
        WHERE workflow='learningSteeringStabilityWorkflow' AND input::jsonb->>'userId'=$1 ORDER BY created_at DESC LIMIT 1`, [session.userId])).rows
      if (runs[0] && !isTerminalStatus(runs[0].status)) return { workflowRunId: runs[0].workflow_run_id, existing: true, panel }
      const { runId } = await rpc.startWorkflow('learningSteeringStabilityWorkflow', { userId: session.userId }, { wire: { type: 'internal', pikkuUserId: session.userId } })
      return { workflowRunId: runId, existing: false, panel }
    })
  },
})

export const getSteeringStability = pikkuFunc({
  title: 'Read how stable the steering judge is on the signed-in learner\'s panel', description: 'Per dimension: pooled within-episode sd, degrees of freedom, abstain agreement. Calls no model.',
  expose: true, readonly: true, scopes: ['admin'], input: ArchiveEmpty, output: SteeringStability,
  func: async (_services, _data, { session }) => {
    assertLearningLocalMvpEnabled()
    return steeringStability(session.userId)
  },
})
