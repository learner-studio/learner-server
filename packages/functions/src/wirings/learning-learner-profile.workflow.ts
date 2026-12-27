import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { ArchiveDispatchInput } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import { ProfileOutcome } from '@learner/core/lib/learning/learning-learner-profile.js'

/**
 * One learner's profile (docs/specs/memory-upgrade-plan.md, upgrade 4). The coalescer's `profile` lane starts it, at
 * most once a day per learner, after a reactive grading pass settled (settleLearningReactivePassStep). The model is
 * called only when the inputs differ from the current profile's, once per inputs: the call is reserved first and
 * driven under the shared attempt lease, so a resumed run adopts or repeats it and publishes one revision.
 */
export const learningLearnerProfileWorkflow = pikkuWorkflowFunc({
  // The lane starts the run for its learner (the run's owner); each step applies its own rules.
  auth: false,
  title: 'Write one learner\'s evidence-cited profile', input: ArchiveDispatchInput, output: ProfileOutcome,
  func: async ({}, data, { workflow }) => {
    const pass = await workflow.do('Claim the profile generation', 'claimLearningLearnerProfilePassStep', { ...data, runId: workflow.runId }, { retries: 2, retryDelay: '1s' })
    const collected = await workflow.do('Collect the profile inputs', 'collectLearningLearnerProfileInputsStep', { userId: data.userId }, { retries: 2, retryDelay: '5s' })
    if (!collected.skip) {
      await workflow.do('Write the profile with one model call', 'writeLearningLearnerProfileStep', collected, { retries: 3, retryDelay: '5s' })
    }
    const published = await workflow.do('Publish the validated profile once', 'publishLearningLearnerProfileStep', { userId: collected.userId, inputsSha256: collected.inputsSha256 }, { retries: 2, retryDelay: '1s' })
    await workflow.do('Settle the profile generation', 'settleLearningLearnerProfilePassStep', pass, { retries: 2, retryDelay: '1s' })
    return published
  },
})
