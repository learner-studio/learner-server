import { pikkuWorkflowFunc } from '#pikku/workflow/pikku-workflow-types.gen.js'
import { z } from 'zod'
import { LearningIndexStatus } from '@learner/core/lib/learning/learning-semantic-index.js'
import { ArchiveDispatchInput } from '@learner/core/lib/learning/learning-archive-coordinator.js'

export const LearningSemanticIndexWorkflowInput = ArchiveDispatchInput.partial().extend({ maxMessages: z.number().int().min(1).max(100).optional() })
export const learningSemanticIndexWorkflow = pikkuWorkflowFunc({
  // A schedule or queue job starts the run with no owner; each step applies its own rules.
  auth: false,
  title: 'Canonical Learning archive semantic index', input: LearningSemanticIndexWorkflowInput, output: LearningIndexStatus,
  func: async ({}, data, { workflow }) => {
    await workflow.sleep('Coalesce canonical arrivals','1s')
    const pass=await workflow.do('Claim index notification generation','claimLearningIndexPassStep',{...data,runId:workflow.runId},{retries:2,retryDelay:'1s'})
    const frozen = await workflow.do('Freeze canonical membership', 'freezeLearningIndexStep', { runId: workflow.runId, maxMessages: data.maxMessages }, { retries: 2, retryDelay: '5s' })
    const plan = await workflow.do('Chunk canonical messages by the model tokenizer', 'chunkLearningIndexStep', frozen, { retries: 2, retryDelay: '5s' })
    // One step per slice of the run's pending chunks: a killed step is run again whole, and a vector is keyed by its chunk.
    for (const step of plan.embedSteps) {
      await workflow.do('Embed source chunks into the vector table', 'embedLearningIndexStep', frozen, { retries: 2, retryDelay: '5s' })
    }
    const result=await workflow.do('Publish source coverage', 'finishLearningIndexStep', frozen, { retries: 2, retryDelay: '5s' })
    await workflow.do('Settle indexed notification generation','settleLearningIndexPassStep',pass,{retries:2,retryDelay:'1s'})
    await workflow.do('Wake related concept routing without waiting for mastery','wakeLearningReactiveRoutingStep',frozen,{retries:2,retryDelay:'1s'})
    await workflow.do('Dispatch index follow-up','dispatchLearningIndexStep',{}, {retries:2,retryDelay:'1s'})
    await workflow.do('Admit conversations closed by an idle gap','admitLearningEpisodesStep',{}, {retries:2,retryDelay:'1s'})
    return result
  },
})
