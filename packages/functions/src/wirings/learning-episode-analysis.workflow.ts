import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { z } from 'zod'
import { ArchiveDispatchInput } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import { EpisodeJudgment } from '@learner/core/lib/learning/learning-episodes.js'

export const LearningEpisodeAnalysisOutput = z.object({ artifactId: z.string().uuid().nullable(), judgment: EpisodeJudgment.nullable() })

/**
 * One closed conversation (docs/specs/memory-upgrade-plan.md, upgrade 5): its episode artifact, then one steering
 * judgment of it with a three-line cited note. Started only by the episode coalescer (admitLearningEpisodesStep). The
 * judge call is reserved and runs under the shared attempt lease, so a resumed run never judges an episode twice. A
 * conversation that went on before its pass ran has no artifact and is not judged: its next closure is.
 */
export const learningEpisodeAnalysisWorkflow = pikkuWorkflowFunc({
  // The coalescer starts the run with no session; each step applies its own rules.
  auth: false,
  title: 'Capture one closed conversation as an episode and judge its steering', input: ArchiveDispatchInput, output: LearningEpisodeAnalysisOutput,
  func: async ({}, data, { workflow }) => {
    const pass = await workflow.do('Claim the admitted closure', 'claimLearningEpisodePassStep', { ...data, runId: workflow.runId }, { retries: 2, retryDelay: '1s' })
    const episode = await workflow.do('Build the episode from immutable messages', 'buildLearningEpisodeStep', pass, { retries: 2, retryDelay: '5s' })
    let judgment: z.infer<typeof EpisodeJudgment> | null = null
    if (episode.artifactId) {
      const judged = await workflow.do('Judge the steering of the episode once', 'judgeLearningEpisodeStep', { artifactId: episode.artifactId, replicate: 0 }, { retries: 3, retryDelay: '5s' })
      judgment = judged
    }
    await workflow.do('Acknowledge the analysed closure', 'settleLearningEpisodePassStep', pass, { retries: 2, retryDelay: '1s' })
    await workflow.do('Admit the next closed conversation', 'admitLearningEpisodesStep', {}, { retries: 2, retryDelay: '1s' })
    return { artifactId: episode.artifactId, judgment }
  },
})
