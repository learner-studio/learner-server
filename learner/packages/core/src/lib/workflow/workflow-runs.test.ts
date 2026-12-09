import { describe, expect, test } from 'bun:test'
import type { WorkflowRun, WorkflowRunService, WorkflowService } from '@pikku/core/workflow'
import { cancelRunForUser, isRunActive, isTerminalStatus, STOPPED_WORKFLOW_STATUSES } from './workflow-runs.js'

// @pikku/core 0.12.156 ends a failed run that unwound its steps `compensated` (or `compensation_failed`): terminal.
describe('the unwind statuses are terminal', () => {
  const run = (status: string): WorkflowRun => ({ id: 'r1', workflow: 'w', status: status as WorkflowRun['status'], input: {}, wire: { type: 'http', pikkuUserId: 'u1' }, createdAt: new Date(), updatedAt: new Date() })

  test('a run stopped without completing is any terminal status but completed', () => {
    expect(STOPPED_WORKFLOW_STATUSES.every(isTerminalStatus)).toBe(true)
    expect([...STOPPED_WORKFLOW_STATUSES, 'completed'].sort()).toEqual(['cancelled', 'compensated', 'compensation_failed', 'completed', 'failed'])
  })

  test.each(['compensated', 'compensation_failed'])('%s: not active, and a cancel leaves it as it ended', async (status) => {
    expect(isRunActive(run(status))).toBe(false)
    const written: string[] = []
    const runs = { getRun: async () => run(status) } as unknown as WorkflowRunService
    const workflows = { updateRunStatus: async (_id: string, s: string) => { written.push(s) } } as unknown as WorkflowService
    expect(await cancelRunForUser(runs, workflows, 'u1', 'r1')).toEqual({ found: true, cancelled: false, status })
    expect(written).toEqual([])
  })
})
