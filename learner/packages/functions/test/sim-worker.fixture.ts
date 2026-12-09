import { rpcService } from '@pikku/core/rpc'
import { simStubGrader } from '@learner/core/lib/learning/learning-sim-experiment.js'
import { codexTransport, stubTransport, type SimTransport } from '@learner/core/lib/learning/learning-sim-model.js'
import { pikkuServerLifecycle } from '@pikku/core/lifecycle'
import type { SingletonServices } from '../src/application-types.js'

/**
 * The TEST sim worker (simulated-learner.test.ts): the product worker (`pikku serve` with LEARNER_RUNTIME_ROLE=
 * learning-worker) on the test file's sim database, given this module as `--platform-services`: its lifecycle runs
 * around the app's (beforeStart first), so it installs the stub seams the real sim worker never has: the stub grader, the stub
 * transport, and SIM_TEST (`simTest`: the test's looks). SIM_START ({ workflow, input }) is started once: if a run of
 * that workflow with that input's runId exists, the worker only recovers and drains it. The calls SIM_CODEX_KEY (keys, comma-separated) go
 * through the real Codex transport (the crash harness's fake slow `codex`, so it can be killed mid-call and its
 * detached child adopted). With SIM_HANG=record it prints `HUNG` and never returns inside a grading (settled by the
 * product workflow, its rows not yet written); with SIM_HANG=record-probe, the same inside a probe's grading only; the
 * test then stops it.
 */
export const serverLifecycle = pikkuServerLifecycle<SingletonServices>({ beforeStart: (raw) => {
  const s = raw as typeof raw & Record<string, unknown>
  const grader = simStubGrader(s.learningCurriculumStore)
  const run = grader.run.bind(grader)
  const hang = () => { console.log('HUNG'); return new Promise<never>(() => {}) }
  // recordSimGrade is the only caller with no user id. =record-probe hangs only in a probe's grading (its probe user).
  grader.run = async (runId, userId) => {
    if (userId) return run(runId, userId)
    if (process.env.SIM_HANG === 'record') return hang()
    const out = await run(runId)
    return process.env.SIM_HANG === 'record-probe' && out.userId.endsWith('-probe') ? hang() : out
  }
  s.learningConceptAssessment = grader
  const stub = stubTransport(), codex = codexTransport(s.llmService as Parameters<typeof codexTransport>[0])
  s.simTransport = Object.assign(((spec, durable) => (process.env.SIM_CODEX_KEY ?? '').split(',').includes(spec.callKey) ? codex(spec, durable) : stub(spec)) as SimTransport, { backend: codex.backend })
  if (process.env.SIM_TEST) s.simTest = JSON.parse(process.env.SIM_TEST)
}, afterStart: async (services) => {
  const start = JSON.parse(process.env.SIM_START!) as { workflow: string; input: { runId: string } }
  const prior = (await services.db.query(`SELECT 1 FROM workflow_runs WHERE workflow=$1 AND input::jsonb->>'runId'=$2`, [start.workflow, start.input.runId])).rows.length
  if (!prior) console.log(`STARTED ${(await services.workflowService.startWorkflow(start.workflow, start.input, { type: 'internal' }, rpcService.getContextRPCService(services, {}, false))).runId}`)
} })
