/**
 * Topics outside the catalog become curriculum candidates (docs/specs/memory-upgrade-plan.md, upgrade 7), through the
 * API. Tagged `crash-topics`: scripts/scenarios.ts also runs it on a worker that pauses after the write step (the
 * candidates replaced, the step's checkpoint not written), kills that worker (SIGKILL, then SIGTERM) and starts a new
 * one; the step runs again the run completes, and the learner still has one candidate with the right count.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const uncataloguedTopicsScenario = pikkuScenario({
  title: 'A topic named outside the catalog becomes one curriculum candidate',
  description: 'A turn names an uncatalogued topic; the grouping run, asked for once, lists it as one candidate counting every turn that named it.',
  tags: ['crash-topics'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('uncataloguedTopicsScenario needs the operator virtual user: run it with `bun scripts/scenarios.ts`')
    const topic = await scenario.given('a turn named a topic outside the catalog', 'namesAnUncataloguedTopic', {}, { virtualUser: virtualUsers.operator })
    const request = await scenario.given('picks a request id', 'freshId', { of: 'request' })
    const first = await scenario.do('asks for the topics to be grouped', 'groupLearningUncataloguedTopics', { requestId: request.id }, { virtualUser: virtualUsers.operator })
    const again = await scenario.do('asks again with the same request id', 'groupLearningUncataloguedTopics', { requestId: request.id }, { virtualUser: virtualUsers.operator })
    await scenario.then('the repeat answers the first run instead of starting a second', 'answersTheSameRun', { first, again })
    // A killed worker's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const run = await scenario.expectEventually('the grouping run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: first.workflowRunId },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('one learner grouped into one candidate', 'endedAs', { run, status: 'completed', output: { owners: 1, candidates: 1 } })
    const listed = await scenario.then('the topic is one candidate', 'seesTheTopicAsOneCandidate', { topic }, { virtualUser: virtualUsers.operator })
    return listed
  },
})

export const uncataloguedTopicsFeature = pikkuFeature({
  name: 'Uncatalogued topics',
  description: 'What a learner works on outside the catalog is kept as curriculum candidates',
  tags: ['crash-topics'],
  document: false,
  scenarios: [uncataloguedTopicsScenario],
})
