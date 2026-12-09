import { rpcService } from '@pikku/core/rpc'
import { pikkuServerLifecycle } from '@pikku/core/lifecycle'
import type { SingletonServices } from '../src/application-types.js'

/**
 * The worker of failure-handlers.test.ts (`pikku serve`, LEARNER_RUNTIME_ROLE=learning-worker), given this module as
 * `--platform-services`. FH_STUB_CLI_VECTOR=true swaps learningCliVectorE2E for a stub whose prepare succeeds, whose
 * model call fails, and whose failAndClean records one row in the test's `fh_effects` table (the effect the test
 * counts), idempotently, as the real handlers are. FH_START ({ workflow, input }) is started once: if a run of that workflow with that input's runId exists,
 * the worker only recovers it.
 */
export const serverLifecycle = pikkuServerLifecycle<SingletonServices>({ beforeStart: (raw) => {
  if (process.env.FH_STUB_CLI_VECTOR !== 'true') return
  const s = raw as typeof raw & Record<string, unknown>
  const db = raw.db
  s.learningCliVectorE2E = {
    prepare: async (input: { runId: string }) => ({ runId: input.runId }),
    call: async () => { throw new Error('the fake model call failed') },
    inspectOrNull: async (runId: string) => ({ runId }),
    failAndClean: async (runId: string, error: unknown) => { await db.query('INSERT INTO fh_effects(run_id, message) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING', [runId, (error as Error).message]) },
  } as unknown as SingletonServices['learningCliVectorE2E']
}, afterStart: async (services) => {
  const start = JSON.parse(process.env.FH_START!) as { workflow: string; input: { runId: string } }
  const prior = (await services.db.query(`SELECT 1 FROM workflow_runs WHERE workflow=$1 AND input::jsonb->>'runId'=$2`, [start.workflow, start.input.runId])).rows.length
  if (!prior) console.log(`STARTED ${(await services.workflowService.startWorkflow(start.workflow, start.input, { type: 'internal' }, rpcService.getContextRPCService(services, {}, false))).runId}`)
} })
