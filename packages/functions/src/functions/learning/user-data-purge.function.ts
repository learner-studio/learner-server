import { z } from 'zod'
import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { priorRun } from '../../runtime/start-once.js'
import { STOPPED_WORKFLOW_STATUSES } from '@learner/core/lib/workflow/workflow-runs.js'
import { finishUserDataPurge, freezeUserDataPurge, getUserDataPurge, purgeUserAssessments, purgeUserLiveData, stopUserGrading } from '@learner/core/lib/learning/learning-user-data-purge.js'

export const PurgeUserDataInput = z.object({ userId: z.string().min(1).optional().describe('Whose data to purge; the caller\'s own when omitted') })
export const UserDataPurgeRef = z.object({ purgeId: z.string().uuid() })
export const UserDataPurgeCounts = z.record(z.string(), z.number())
export const UserDataPurgeOutput = z.object({
  purgeId: z.string(), userId: z.string(), status: z.enum(['frozen', 'completed']),
  counts: UserDataPurgeCounts, requestedBy: z.string(), createdAt: z.string(), completedAt: z.string().nullable(),
})

export const purgeLearningUserData = pikkuFunc({
  title: 'Purge one person\'s learning data: live turns, hook traces, scores, grading history and live grading state',
  expose: true, scopes: ['admin'], input: PurgeUserDataInput, output: UserDataPurgeOutput,
  func: async ({}, { userId }, { session, rpc }) => {
    assertLearningLocalMvpEnabled()
    const purgeId = await freezeUserDataPurge(userId ?? session.userId, session.userId)
    if (!await priorRun('learningUserDataPurgeWorkflow', { purgeId }, 'purgeId', [...STOPPED_WORKFLOW_STATUSES])) {
      await rpc.startWorkflow('learningUserDataPurgeWorkflow', { purgeId }, { wire: { type: 'http', pikkuUserId: session.userId } })
    }
    return getUserDataPurge(purgeId)
  },
})

export const getLearningUserDataPurge = pikkuFunc({
  title: 'Read one user-data purge: status and what it removed', expose: true, readonly: true, scopes: ['admin'],
  input: UserDataPurgeRef, output: UserDataPurgeOutput,
  func: async ({}, { purgeId }) => getUserDataPurge(purgeId),
})

export const purgeUserLiveDataStep = pikkuSessionlessFunc({ input: UserDataPurgeRef, output: UserDataPurgeCounts, func: async ({}, { purgeId }) => purgeUserLiveData(purgeId) })
// Live grading must not admit or route the person's sessions mid-purge.
export const stopUserGradingStep = pikkuSessionlessFunc({ input: UserDataPurgeRef, output: UserDataPurgeCounts,
  func: async ({ locks }, { purgeId }) => locks.withLock('learning-reactive', 'routing', () => locks.withLock('learning-reactive', 'admission', () => stopUserGrading(purgeId))) })
export const purgeUserAssessmentsStep = pikkuSessionlessFunc({ input: UserDataPurgeRef, output: UserDataPurgeCounts, func: async ({}, { purgeId }) => purgeUserAssessments(purgeId) })
export const UserDataPurgeDone = UserDataPurgeRef.extend({ status: z.enum(['frozen', 'completed']) })
export const finishUserDataPurgeStep = pikkuSessionlessFunc({ input: UserDataPurgeRef, output: UserDataPurgeDone,
  func: async ({}, { purgeId }) => { const { status } = await finishUserDataPurge(purgeId); return { purgeId, status } } })
