import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { ArchiveClaimInput, ArchiveDispatchOutput, ArchiveEmpty, ArchivePass } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import { EpisodeAdmitResult, EpisodeJudgment, admitClosedConversations, buildEpisode, episodeCoalescer, episodeOwner, judgeEpisode } from '@learner/core/lib/learning/learning-episodes.js'
import { learningAdmissionPaused } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { EpisodeArtifactSchema, OutcomeSteeringJudgmentSchema } from '@learner/core/lib/learning/outcome-steering.js'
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
