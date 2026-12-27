import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { SteeringStability } from '@learner/core/lib/learning/learning-episodes.js'
import { SteeringStabilityInput } from '../functions/learning/learning-episodes.function.js'

/**
 * The steering judge's stability check on one learner's fixed panel (docs/specs/memory-upgrade-plan.md, upgrade 5's
 * gate; the drift panel's design). Each repeat judgment is its own durable step, reserved before its call, so a
 * resumed run continues where it stopped and judges nothing twice; a later run only fills in what is missing.
 */
export const learningSteeringStabilityWorkflow = pikkuWorkflowFunc({
  // Its steps apply their own rules; the run belongs to the learner in its input.
  auth: false,
  title: 'Judge the fixed steering panel again and pool the spread', input: SteeringStabilityInput, output: SteeringStability,
  func: async ({}, data, { workflow }) => {
    const plan = await workflow.do('List the panel repeat judgments', 'planSteeringStabilityStep', data, { retries: 2, retryDelay: '5s' })
    for (const item of plan.items) {
      await workflow.do('Judge one panel episode again', 'judgeLearningEpisodeStep', item, { retries: 3, retryDelay: '5s' })
    }
    const summary = await workflow.do('Pool the spread per dimension', 'summarizeSteeringStabilityStep', data, { retries: 2, retryDelay: '5s' })
    return summary
  },
})
