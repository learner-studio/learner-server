import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pikkuState } from '@pikku/core/state'
import { verifyScopes } from '@pikku/core/scope'
import { currentCliContext } from '@learner/llm/lib/cli/cli-telemetry.js'
import type { Session } from '@learner/core/runtime/index.js'
import { checkAccess, learnerCallScope } from '../src/middleware/learner.middleware.js'
import '../.pikku/function/pikku-functions-meta.gen.js'

const ROOT = join(import.meta.dir, '..')
const httpMeta = JSON.parse(readFileSync(join(ROOT, '.pikku/http/pikku-http-wirings-meta.gen.json'), 'utf8')) as Record<string, Record<string, { pikkuFuncId: string }>>
const routed = new Set(Object.values(httpMeta).flatMap((byRoute) => Object.values(byRoute).map((m) => m.pikkuFuncId)).filter((name) => name !== 'rpcCaller'))
const session = (scopes: string[]): Session => ({ userId: 'u', email: 'x@devices.learner.invalid', scopes })
const services = { logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as never
afterEach(() => { delete process.env.LEARNER_FAULT_PAUSE_AFTER_STEP_RPC })

// A confined credential (docs/specs/server-desktop-pairing.md, "Confined credentials") reaches only the functions
// that opt in; every other externally reachable function, shared or Pikku-native, including any added later, refuses it.
describe('confined credentials', () => {
  const meta = pikkuState(null, 'function', 'meta')
  const reachable = Object.keys(meta).filter((name) => meta[name].funcWrapper !== 'pikkuWorkflowFunc' && (meta[name].expose || routed.has(name)))
  const callable = (s: Session) => reachable.filter((name) => {
    try {
      checkAccess(name, routed.has(name) && !meta[name].expose ? 'route' : 'rpc', s)
      verifyScopes(meta[name].scopes, s as never)
      return true
    } catch {
      return false
    }
  }).sort()

  test('ci-mint reaches only the test-device lifecycle', () => {
    expect(callable(session(['ci-mint']))).toEqual(['createTestDevice', 'revokeTestDevice', 'seedMasteryGain'])
  })

  test('a pairing session reaches only the key exchange and its confirm, and no other credential reaches them', () => {
    expect(callable(session(['pairing']))).toEqual(['confirmDeviceKey', 'exchangeDeviceSession'])
    for (const scopes of [['device'], ['device:test'], ['ci-mint'], ['admin', 'device:test:mastery']]) expect(callable(session(scopes))).not.toContain('exchangeDeviceSession')
  })

  // The web UI inside the app: only a real device's key opens a web session, so no confined credential, and no web session
  // (its owner's scopes) either, can.
  test('only a paired device reaches createWebSession', () => {
    expect(callable(session(['device']))).toContain('createWebSession')
    for (const scopes of [['device:test'], ['ci-mint'], ['pairing'], ['admin', 'device:test:mastery'], []]) expect(callable(session(scopes))).not.toContain('createWebSession')
  })

  test('a test device reaches only its heartbeat, its endpoints, its own feed and feedback, and the coach design', () => {
    expect(callable(session(['device:test']))).toEqual(
      ['getBaselineStatus', 'getMasteryNotifications', 'getPairingEndpoints', 'getSpeakingCoachDesign', 'recordAppHeartbeat', 'recordNotificationFeedback'])
  })

  // The Claude Code hook a paired Mac runs signs in with its device key (clients/hook/src/install.ts); each of
  // these chooses the learner in its body (hookLearnerFor), which is where a scopeless sign-in is refused.
  test('a real device key reaches the Learning hook transport; a test device and the CI minter do not', () => {
    const hook = ['beginLearningFeedbackTurn', 'getLearningFeedbackCatalog', 'getLearningHookContext', 'notifyLearningTranscriptChanged',
      'recordLearningFeedbackTrace', 'recordLearningHookHealth', 'submitLearningTurnFeedback']
    for (const name of hook) {
      expect(callable(session(['device']))).toContain(name)
      expect(callable(session(['admin', 'device:test:mastery']))).toContain(name)
      expect(callable(session(['device:test']))).not.toContain(name)
      expect(callable(session(['ci-mint']))).not.toContain(name)
    }
  })

  test('a real device key is not narrowed, and an admin cannot call the ci-mint functions', () => {
    const app = callable(session(['device']))
    for (const name of ['recordHabitEvents', 'recordCalls', 'uploadTranscript', 'getBaselineStatus']) expect(app).toContain(name)
    expect(app).not.toContain('selectLearningDriftPanel')
    expect(app).not.toContain('decidePairing')
    expect(callable(session(['admin', 'device:test:mastery']))).not.toContain('createTestDevice')
    for (const name of ['selectLearningDriftPanel', 'decidePairing']) expect(callable(session(['admin', 'device:test:mastery']))).toContain(name)
  })
})

// The access rules themselves are driven through real requests in http-access.test.ts.
describe('externalAccess', () => {
  test('is on every HTTP route (the \'*\' group), so no route skips it', () => {
    const meta = JSON.parse(readFileSync(join(ROOT, '.pikku/http/pikku-http-wirings-meta.gen.json'), 'utf8')) as Record<string, Record<string, { middleware?: unknown[] }>>
    const routes = Object.entries(meta).flatMap(([method, byRoute]) => Object.entries(byRoute).map(([route, m]) => ({ id: `${method} ${route}`, middleware: m.middleware ?? [] })))
    expect(routes.map((r) => r.id)).toEqual(expect.arrayContaining(['get /api/health', 'post /api/learning/hooks/:provider', 'post /api/webhooks/readai/:token', 'post /api/internal/hindsight/v1/chat/completions', 'post /rpc/:rpcName']))
    expect(routes.filter((r) => !r.middleware.some((m) => JSON.stringify(m) === JSON.stringify({ type: 'http', route: '*' }))).map((r) => r.id)).toEqual([])
  })
})

describe('learnerCallScope (telemetry scope and fault pause around a native function)', () => {
  const run = async (functionId: string, wire: Record<string, unknown>) => {
    let seen: { label?: string; jobId?: string } = {}
    const started = Date.now()
    await learnerCallScope(services, { functionId, ...wire } as never, async () => { const { label, jobId } = currentCliContext(); seen = { label, jobId } })
    return { ...seen, ms: Date.now() - started }
  }

  test('a step\'s model calls carry the function and its run', async () => {
    expect(await run('regradeLearningDriftPanelItemStep', { workflowStep: { runId: 'run-1', invocationId: 'i', stepId: 's' } }))
      .toMatchObject({ label: 'regradeLearningDriftPanelItemStep', jobId: 'run-1' })
    expect(await run('runLearningDriftPanel', {})).toMatchObject({ label: 'runLearningDriftPanel', jobId: undefined })
  })

  test('LEARNER_FAULT_PAUSE_AFTER_STEP_RPC holds the named step after its body, and only a step', async () => {
    process.env.LEARNER_FAULT_PAUSE_AFTER_STEP_RPC = 'planLearningDriftPanelWeekStep:300'
    expect((await run('planLearningDriftPanelWeekStep', { workflowStep: { runId: 'run-2', invocationId: 'i', stepId: 's' } })).ms).toBeGreaterThanOrEqual(290)
    expect((await run('planLearningDriftPanelWeekStep', {})).ms).toBeLessThan(200)
    expect((await run('summarizeLearningDriftPanelWeekStep', { workflowStep: { runId: 'run-3', invocationId: 'i', stepId: 's' } })).ms).toBeLessThan(200)
  })
})
