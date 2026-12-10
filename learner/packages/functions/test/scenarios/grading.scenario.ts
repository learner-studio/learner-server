/**
 * Grading through the API, with the model faked at its edge: a slow `codex` CLI that counts every (paid) call. The runner
 * (scripts/scenarios.ts) seeds each case and starts its run (seed.fixture.ts, as restart-recovery and
 * reactive-stall-check did), names the run to the scenario in LEARNER_SCENARIO_RUNS, starts the worker on the fake,
 * kills it mid-call (the CRASHES entry of the case's tag) and starts another; the scenario reads the run over the API.
 * A grading's run and its receipt are the operator's, read through their owner's RPCs. What the API does not show
 * (replicates, leases, reclaims, paid calls) the runner checks after. Tagged `graded`: the plain run holds these back,
 * since no worker there has a model. The stall check runs once the crash cases are done (its owners' reactive rows
 * would reach the other cases).
 */
import { isTerminalStatus } from '@learner/core/lib/workflow/workflow-runs.js'
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

const NEEDS = 'needs the runner\'s seeded run: run it with `bun learner/scripts/scenarios.ts`'
const seeded = (name: string) => {
  const id = (JSON.parse(process.env.LEARNER_SCENARIO_RUNS ?? '{}') as Record<string, string>)[name]
  if (!id) throw new Error(`no seeded ${name} run: the scenario ${NEEDS}`)
  return id
}

export const driftRegradeScenario = pikkuScenario({
  title: 'A drift panel week whose worker is killed mid-regrade completes with one regrade',
  description: 'A one-item panel; its regrade call is killed with the worker, or with the worker and the CLI child.',
  tags: ['graded', 'crash-regrade', 'crash-regrade-group'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`driftRegradeScenario ${NEEDS}`)
    // A killed worker's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const run = await scenario.expectEventually('the week\'s run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: seeded('grading') },
      (r) => isTerminalStatus(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('one completed regrade, nothing uncertain', 'endedAs',
      { run, status: 'completed', output: { planned: 1, completed: 1, failed: 0, uncertain: 0, reserved: 0, calls: 1 } })
  },
})

export const assessmentScenario = pikkuScenario({
  title: 'A grading whose worker is killed mid-call publishes one reading',
  description: 'Replicate grading on; the main or the replicate call is killed with the worker, or with the worker and the CLI child.',
  tags: ['graded', 'crash-grading', 'crash-replicate', 'crash-grading-group'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`assessmentScenario ${NEEDS}`)
    const run = await scenario.expectEventually('the grading run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: seeded('grading') },
      (r) => isTerminalStatus(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it published its reading', 'endedAs', { run, status: 'completed', output: { status: 'completed' } })
    await scenario.expectEventually('its owner reads its completed receipt', 'getLearningAssessmentRun', { runId: seeded('assessment') },
      (r) => r.status === 'completed' && r.receipt?.status === 'completed', { virtualUser: virtualUsers.operator, within: '10s' })
  },
})

export const meteredScenario = pikkuScenario({
  title: 'A metered grading whose call is killed is never paid again and publishes nothing',
  description: 'The worker and the CLI child are killed mid-call on a backend declared metered.',
  tags: ['graded', 'crash-metered'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`meteredScenario ${NEEDS}`)
    const run = await scenario.expectEventually('the grading run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: seeded('grading') },
      (r) => isTerminalStatus(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it published nothing', 'endedAs', { run, status: 'completed', output: { status: 'uncertain' } })
    // The refused call stays reserved with no receipt (the read calls it uncertain after 7.5 min): nothing recorded as graded.
    await scenario.expectEventually('its owner reads it reserved, with no receipt', 'getLearningAssessmentRun', { runId: seeded('assessment') },
      (r) => r.receipt === null && r.status === 'reserved', { virtualUser: virtualUsers.operator, within: '10s' })
  },
})

export const stallCheckScenario = pikkuScenario({
  title: 'The reactive stall check fails on a stalled owner with the reason, and passes an idle one',
  description: 'Seeded owners, each reading its own check: otherOperator with a concept waiting 7 h and no settled pass, the operator idle. The check\'s fail step has no retries.',
  tags: ['stall-check'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`stallCheckScenario ${NEEDS}`)
    const read = (name: string, virtualUser: typeof virtualUsers.operator) => scenario.expectEventually(`the ${name} owner's check finishes`, 'getLearningWorkflowRun',
      { workflowRunId: seeded(name) }, (r) => isTerminalStatus(r.status), { virtualUser, within: '2m', interval: '1s' })
    const stalled = await read('stalled', virtualUsers.otherOperator)
    await scenario.then('it failed in its fail step, naming the owner and the wait', 'endedAs',
      { run: stalled, status: 'failed', reasons: [`Reactive grading stalled: ${seeded('stalledUser')}: `, 'Grading stalled: 1 concepts waiting since'] })
    const idle = await read('idle', virtualUsers.operator)
    await scenario.then('the idle owner passed green', 'endedAs', { run: idle, status: 'completed', output: { checked: 1, status: 'ok', messages: [] } })
  },
})

export const gradingFeature = pikkuFeature({
  name: 'Grading',
  description: 'Gradings finish with one effect when their worker dies mid-call; a stalled grading pipeline is reported',
  tags: ['grading'],
  document: false,
  scenarios: [driftRegradeScenario, assessmentScenario, meteredScenario, stallCheckScenario],
})
