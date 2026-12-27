import { z } from 'zod'
import { pikkuFunc, pikkuSessionlessFunc, pikkuVoidFunc } from '#pikku/function'
import { priorRun } from '../../runtime/start-once.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { STOPPED_WORKFLOW_STATUSES } from '@learner/core/lib/workflow/workflow-runs.js'
import { weekOf } from '@learner/core/lib/learning/grader-drift-panel.js'
import { TopicCandidate, TopicOwners, collectTopicLabels, groupTopicLabels, listTopicCandidates, replaceTopicCandidates } from '@learner/core/lib/learning/learning-uncatalogued-topics.js'

/**
 * Topics worked on outside the catalog become curriculum candidates (docs/specs/memory-upgrade-plan.md, upgrade 7):
 * learningUncataloguedTopicsWorkflow groups the labels submitted turns carry, weekly for every learner and on request
 * for one. Each run replaces a learner's candidates whole, so any number of runs and re-run steps leave one set.
 */
export const UncataloguedTopicsInput = z.object({ key: z.string(), userId: z.string().optional() })
export const UncataloguedTopicsOutput = z.object({ owners: z.number().int(), candidates: z.number().int() })

export const collectLearningUncataloguedLabelsStep = pikkuSessionlessFunc({
  title: 'Collect the window\'s uncatalogued labels per learner, grouped by normalized text', input: UncataloguedTopicsInput, output: TopicOwners,
  func: async (_services, { userId }) => collectTopicLabels(metaDbQuery, userId ?? null),
})

export const writeLearningTopicCandidatesStep = pikkuSessionlessFunc({
  title: 'Merge labels that mean the same topic by cosine and replace each learner\'s candidates', input: TopicOwners, output: UncataloguedTopicsOutput,
  func: async ({ learningVectorTurns }, { owners, readAt }) => {
    let candidates = 0
    for (const { userId, labels } of owners) {
      // One label has nothing to merge with: no model is started for it.
      const vectors = labels.length > 1 ? await learningVectorTurns.embeddings(labels.map((l) => l.label)) : labels.map(() => [1])
      const grouped = groupTopicLabels(labels, vectors)
      await replaceTopicCandidates(metaDbQuery, userId, grouped, readAt)
      candidates += grouped.length
    }
    return { owners: owners.length, candidates }
  },
})

/** SCHEDULES: learning-uncatalogued-topics, daily 05:00 UTC: Monday's tick starts the week's run; a later tick only retries a failed or cancelled one. */
export const scheduledLearningUncataloguedTopics = pikkuVoidFunc({
  func: async ({ locks }, _data, { rpc }) => {
    await locks.withLock('learning-uncatalogued-topics', 'weekly', async () => {
      const input: z.infer<typeof UncataloguedTopicsInput> = { key: `week:${weekOf(new Date())}` }
      if (await priorRun('learningUncataloguedTopicsWorkflow', input, 'key', [...STOPPED_WORKFLOW_STATUSES])) return
      await rpc.startWorkflow('learningUncataloguedTopicsWorkflow', input, { wire: { type: 'scheduled' } })
    })
  },
})

export const GroupLearningUncataloguedTopicsInput = z.object({ requestId: z.string().uuid() })
export const GroupLearningUncataloguedTopicsOutput = z.object({ workflowRunId: z.string(), existing: z.boolean() })
export const groupLearningUncataloguedTopics = pikkuFunc({
  title: 'Group the signed-in learner\'s uncatalogued topics into curriculum candidates now (once per request id)', expose: true, scopes: ['admin'],
  input: GroupLearningUncataloguedTopicsInput, output: GroupLearningUncataloguedTopicsOutput,
  func: async ({ locks }, { requestId }, { session, rpc }) => {
    assertLearningLocalMvpEnabled()
    return locks.withLock('learning-uncatalogued-topics', `request:${requestId}`, async () => {
      const input: z.infer<typeof UncataloguedTopicsInput> = { key: `request:${requestId}`, userId: session.userId }
      const prior = await priorRun('learningUncataloguedTopicsWorkflow', input, 'key')
      if (prior) return { workflowRunId: prior.workflow_run_id, existing: true }
      return { workflowRunId: (await rpc.startWorkflow('learningUncataloguedTopicsWorkflow', input, { wire: { type: 'internal', pikkuUserId: session.userId } })).runId, existing: false }
    })
  },
})

export const ListLearningTopicCandidatesInput = z.object({})
export const ListLearningTopicCandidatesOutput = z.object({ candidates: z.array(TopicCandidate), submittedTurns: z.number().int(), zeroMatchTurns: z.number().int() })
export const listLearningTopicCandidates = pikkuFunc({
  title: 'Topics the signed-in learner worked on outside the catalog, and the share of turns that matched no concept', expose: true, readonly: true,
  input: ListLearningTopicCandidatesInput, output: ListLearningTopicCandidatesOutput,
  func: async (_services, _data, { session }) => {
    assertLearningLocalMvpEnabled()
    return listTopicCandidates(metaDbQuery, session.userId)
  },
})
