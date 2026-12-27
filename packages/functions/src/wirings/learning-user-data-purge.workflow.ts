import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { UserDataPurgeDone, UserDataPurgeRef } from '../functions/learning/user-data-purge.function.js'

/** Purge one person's learning data. Every step is idempotent over the purge record. */
export const learningUserDataPurgeWorkflow = pikkuWorkflowFunc({ auth: false, title: 'Purge a person\'s learning data: live turns and traces, live grading state, grading history', input: UserDataPurgeRef, output: UserDataPurgeDone,
  func: async ({}, data, { workflow }) => {
    await workflow.do('Delete live turns and hook traces', 'purgeUserLiveDataStep', data, { retries: 2, retryDelay: '5s' })
    await workflow.do('Stop live grading of the person', 'stopUserGradingStep', data, { retries: 2, retryDelay: '5s' })
    await workflow.do('Purge scores and grading history', 'purgeUserAssessmentsStep', data, { retries: 2, retryDelay: '5s' })
    return await workflow.do('Record what was removed', 'finishUserDataPurgeStep', data, { retries: 2, retryDelay: '1s' })
  },
})
