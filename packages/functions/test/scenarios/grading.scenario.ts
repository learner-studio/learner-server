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
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

const NEEDS = 'needs the runner\'s seeded run: run it with `bun scripts/scenarios.ts`'

export const driftRegradeScenario = pikkuScenario({
  title: 'A drift panel week whose worker is killed mid-regrade completes with one regrade',
  description: 'A one-item panel; its regrade call is killed with the worker, or with the worker and the CLI child.',
  tags: ['graded', 'crash-regrade', 'crash-regrade-group'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`driftRegradeScenario ${NEEDS}`)
    const grading = await scenario.given('the runner seeded and started its grading', 'seededRun', { name: 'grading' })
    // A killed worker's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const run = await scenario.expectEventually('the week\'s run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: grading.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('one completed regrade, nothing uncertain', 'endedAs',
      { run, status: 'completed', output: { planned: 1, completed: 1, failed: 0, uncertain: 0, reserved: 0, calls: 1 } })
  },
})

export const episodeScenario = pikkuScenario({
  title: 'An episode whose worker is killed mid-judgment is judged once',
  description: 'One closed synthetic conversation; its steering judgment call is killed with the worker.',
  tags: ['graded', 'crash-episode'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`episodeScenario ${NEEDS}`)
    const pass = await scenario.given('the runner seeded a closed conversation and started its pass', 'seededRun', { name: 'grading' })
    const run = await scenario.expectEventually('the episode pass finishes on its own', 'getLearningWorkflowRun', { workflowRunId: pass.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it ended completed', 'endedAs', { run, status: 'completed' })
  },
})

export const stabilityScenario = pikkuScenario({
  title: 'A steering stability check whose worker is killed mid-judgment judges each repeat once',
  description: 'A one-episode panel; the first of its three repeat judgments is killed with the worker.',
  tags: ['graded', 'crash-stability'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`stabilityScenario ${NEEDS}`)
    const check = await scenario.given('the runner seeded a one-episode panel and started its check', 'seededRun', { name: 'grading' })
    const run = await scenario.expectEventually('the check finishes on its own', 'getLearningWorkflowRun', { workflowRunId: check.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('four judgments of the one episode, none failed', 'endedAs', { run, status: 'completed', output: { panel: 1, judgments: 4, failed: 0 } })
  },
})

export const profileScenario = pikkuScenario({
  title: 'A learner profile whose worker is killed mid-call publishes one revision',
  description: 'The operator\'s profile is due; its one model call is killed with the worker.',
  tags: ['graded', 'crash-profile'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`profileScenario ${NEEDS}`)
    const profile = await scenario.given('the runner marked the profile due and the lane admitted it', 'seededRun', { name: 'grading' })
    // A killed worker's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const run = await scenario.expectEventually('the profile run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: profile.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it published the first revision', 'endedAs', { run, status: 'completed', output: { status: 'published', revision: 1 } })
  },
})

export const assessmentScenario = pikkuScenario({
  title: 'A grading whose worker is killed mid-call publishes one reading',
  description: 'Replicate grading on; the main or the replicate call is killed with the worker, or with the worker and the CLI child.',
  tags: ['graded', 'crash-grading', 'crash-replicate', 'crash-grading-group'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`assessmentScenario ${NEEDS}`)
    const grading = await scenario.given('the runner seeded and started its grading', 'seededRun', { name: 'grading' })
    const assessment = await scenario.given('the grading has a receipt', 'seededRun', { name: 'assessment' })
    const run = await scenario.expectEventually('the grading run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: grading.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it published its reading', 'endedAs', { run, status: 'completed', output: { status: 'completed' } })
    await scenario.expectEventually('its owner reads its completed receipt', 'getLearningAssessmentRun', { runId: assessment.id },
      (r) => r.status === 'completed' && r.receipt?.status === 'completed', { virtualUser: virtualUsers.operator, within: '10s' })
  },
})

export const meteredScenario = pikkuScenario({
  title: 'A metered grading whose call is killed is never paid again and publishes nothing',
  description: 'The worker and the CLI child are killed mid-call on a backend declared metered.',
  tags: ['graded', 'crash-metered'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error(`meteredScenario ${NEEDS}`)
    const grading = await scenario.given('the runner seeded and started its grading', 'seededRun', { name: 'grading' })
    const assessment = await scenario.given('the grading has a receipt', 'seededRun', { name: 'assessment' })
    const run = await scenario.expectEventually('the grading run finishes on its own', 'getLearningWorkflowRun', { workflowRunId: grading.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it published nothing', 'endedAs', { run, status: 'completed', output: { status: 'uncertain' } })
    // The refused call stays reserved with no receipt (the read calls it uncertain after 7.5 min): nothing recorded as graded.
    await scenario.expectEventually('its owner reads it reserved, with no receipt', 'getLearningAssessmentRun', { runId: assessment.id },
      (r) => r.receipt === null && r.status === 'reserved', { virtualUser: virtualUsers.operator, within: '10s' })
  },
})

export const stallCheckScenario = pikkuScenario({
  title: 'The reactive stall check fails on a stalled owner with the reason, and passes an idle one',
  description: 'Seeded owners, each reading its own check: otherOperator with a concept waiting 7 h and no settled pass, the operator idle. The check\'s fail step has no retries.',
  tags: ['stall-check'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`stallCheckScenario ${NEEDS}`)
    const stalledUser = await scenario.given('an owner has waited 7 h', 'seededRun', { name: 'stalledUser' })
    const stalledCheck = await scenario.given('the runner started that owner\'s check', 'seededRun', { name: 'stalled' })
    const idleCheck = await scenario.given('the runner started an idle owner\'s check', 'seededRun', { name: 'idle' })
    const stalled = await scenario.expectEventually('the stalled owner\'s check finishes', 'getLearningWorkflowRun', { workflowRunId: stalledCheck.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.otherOperator, within: '2m', interval: '1s' })
    await scenario.then('it failed in its fail step, naming the owner and the wait', 'endedAs',
      { run: stalled, status: 'failed', reasons: [`Reactive grading stalled: ${stalledUser.id}: `, 'Grading stalled: 1 concepts waiting since'] })
    const idle = await scenario.expectEventually('the idle owner\'s check finishes', 'getLearningWorkflowRun', { workflowRunId: idleCheck.id },
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '2m', interval: '1s' })
    await scenario.then('the idle owner passed green', 'endedAs', { run: idle, status: 'completed', output: { checked: 1, status: 'ok', messages: [] } })
  },
})

export const gradingFeature = pikkuFeature({
  name: 'Grading',
  description: 'Gradings finish with one effect when their worker dies mid-call; a stalled grading pipeline is reported',
  tags: ['grading'],
  document: false,
  scenarios: [driftRegradeScenario, episodeScenario, stabilityScenario, profileScenario, assessmentScenario, meteredScenario, stallCheckScenario],
})
