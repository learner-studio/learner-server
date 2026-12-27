/**
 * The semantic index through the API, with the embedding model faked at its edge: a fixture model file read by the
 * real runtime (scripts/scenarios.ts). The runner archives a conversation and starts its index run (seed.fixture.ts),
 * starts the worker so that it pauses after an embed step (its vectors committed, its checkpoint not written), kills
 * it (SIGKILL, then SIGTERM) and starts another; the step runs again and the run completes. The runner then checks
 * what the API does not show: every chunk has exactly one vector. Tagged `graded` with the other seeded cases, so the
 * plain run holds it back.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const semanticIndexScenario = pikkuScenario({
  title: 'An index run whose worker is killed mid-embed completes, and its conversation is searchable',
  description: 'Two archived turns; the worker is killed after an embed step committed its vectors and before the step was recorded.',
  tags: ['graded', 'crash-index'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('semanticIndexScenario needs the runner\'s seeded run: run it with `bun scripts/scenarios.ts`')
    const index = await scenario.given('the runner archived a conversation and started its index run', 'seededRun', { name: 'index' })
    const conversation = await scenario.given('the runner names the conversation', 'seededRun', { name: 'conversation' })
    // A killed worker's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const run = await scenario.expectEventually('the index run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: index.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it ended completed', 'endedAs', { run, status: 'completed' })
    await scenario.expectEventually('a search of the conversation finds its four messages', 'searchLearningIndex', { query: 'tide tables', limit: 12, conversationId: conversation.id },
      (r) => r.hits.length === 4, { virtualUser: virtualUsers.operator, within: '10s', interval: '1s' })
  },
})

export const semanticIndexFeature = pikkuFeature({
  name: 'Semantic index',
  description: 'Canonical messages are embedded and searched in Learner\'s own database',
  tags: ['graded', 'crash-index'],
  document: false,
  scenarios: [semanticIndexScenario],
})
