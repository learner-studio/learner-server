import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { UncataloguedTopicsInput, UncataloguedTopicsOutput } from '../functions/learning/learning-uncatalogued-topics.function.js'

/** Weekly for every learner (SCHEDULES: learning-uncatalogued-topics), or on request for one. Both steps re-run safely: the first only reads, the second replaces. */
export const learningUncataloguedTopicsWorkflow = pikkuWorkflowFunc({ auth: false,
  title: 'Group topics outside the catalog into curriculum candidates', input: UncataloguedTopicsInput, output: UncataloguedTopicsOutput,
  func: async ({}, data, { workflow }) => {
    const collected = await workflow.do('Collect uncatalogued labels', 'collectLearningUncataloguedLabelsStep', data, { retries: 2, retryDelay: '5s' })
    const written = await workflow.do('Merge by cosine and replace the candidates', 'writeLearningTopicCandidatesStep', collected, { retries: 2, retryDelay: '30s' })
    return written
  },
})
