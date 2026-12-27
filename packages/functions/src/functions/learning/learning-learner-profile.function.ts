import { pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { ArchiveClaimInput, ArchiveDispatchOutput, ArchiveEmpty, ArchivePass } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import { ProfileCollected, ProfileKey, ProfileOutcome, collectProfileInputs, profileCoalescer, publishProfile, writeProfile } from '@learner/core/lib/learning/learning-learner-profile.js'
import { learningAdmissionPaused } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { cancelWorkflowRuns } from '@learner/core/lib/workflow/workflow-runs.js'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'

export const ProfileUser = z.object({ userId: z.string() })
export const ProfileWritten = z.object({ status: z.string() })
// The steps of learningLearnerProfileWorkflow (docs/specs/memory-upgrade-plan.md, upgrade 4) and its lane's dispatcher.
const admission = <T>(locks: { withLock<R>(site: string, key: string, fn: () => Promise<R>): Promise<R> }, fn: () => Promise<T>) => locks.withLock('learning-learner-profile', 'admission', fn)

/** The lane's only dispatcher: the reactive settle step and the reactive recovery sweep invoke it. A run idle past the reclaim bound is cancelled; its call is repeatable (one receipt per inputs). */
export const dispatchLearningLearnerProfileStep = pikkuSessionlessFunc({ title: 'Admit learners whose profile is due (at most once a day each)', input: ArchiveEmpty, output: ArchiveDispatchOutput,
  func: async ({ locks, workflowService, workflowRunService }, _data, { rpc }) => {
    if (learningAdmissionPaused()) return { started: 0 }
    assertLearningLocalMvpEnabled()
    return admission(locks, () => profileCoalescer.dispatchArchiveSessions(async (data) => (await rpc.startWorkflow('learningLearnerProfileWorkflow', data, { wire: { type: 'scheduled', pikkuUserId: data.userId } })).runId, undefined, undefined,
      { cancel: async (runId) => { const run = await workflowRunService.getRun(runId); if (run) await cancelWorkflowRuns(workflowService, [run]) } }))
  },
})
export const claimLearningLearnerProfilePassStep = pikkuSessionlessFunc({ input: ArchiveClaimInput, output: ArchivePass,
  func: async ({ locks }, data) => admission(locks, () => profileCoalescer.claimArchivePass(data)),
})
export const collectLearningLearnerProfileInputsStep = pikkuSessionlessFunc({ title: 'Collect what the profile is written from, and whether it changed', input: ProfileUser, output: ProfileCollected,
  func: async ({ learningCurriculumStore }, { userId }) =>
    collectProfileInputs(userId, new Map((await learningCurriculumStore.listGraphs()).flatMap((g) => g.concepts.map((c) => [c.id, c.title] as const)))),
})
export const writeLearningLearnerProfileStep = pikkuSessionlessFunc({ title: 'Write the profile with one model call (reserved first: a replay never pays twice)', input: ProfileCollected, output: ProfileWritten,
  func: async ({ llmService }, data) => writeProfile(llmService, data),
})
export const publishLearningLearnerProfileStep = pikkuSessionlessFunc({ title: 'Append the validated profile as the next revision, once', input: ProfileKey, output: ProfileOutcome,
  func: async (_services, data) => publishProfile(data),
})
export const settleLearningLearnerProfilePassStep = pikkuSessionlessFunc({ input: ArchivePass, output: ArchiveDispatchOutput,
  func: async ({ locks }, data) => admission(locks, () => profileCoalescer.settleArchivePass(data)),
})
