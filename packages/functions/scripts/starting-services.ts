/**
 * The services a script starts workflow runs with, built as `pikku serve` builds them: the config, the generated local
 * services (workflow services included) on one connection, and the platform module's pg-boss queue over them. They
 * only enqueue: this process consumes no queue. Imported late, so a caller sets its environment first. Used by
 * sim-experiment.ts and the scenario runner's seeding (test/scenarios/seed.fixture.ts).
 */
export async function startingServices() {
  await import('../.pikku/pikku-bootstrap.gen.js')
  const { createConfig } = await import('../src/config.js')
  const { createSingletonServices } = await import('../src/services.js')
  const { LocalVariablesService } = await import('@pikku/core/services')
  const { stopSingletonServices } = await import('@pikku/core/utils')
  const { rpcService } = await import('@pikku/core/rpc')
  const { createDatabase } = await import('@learner/core/db/handle.js')
  const { createLocalServices } = await import('../.pikku/pikku-local-services.gen.js')
  const { createPlatformServices } = await import('../src/platform-services.js')
  const config = await createConfig(new LocalVariablesService())
  const local = await createLocalServices(config, { kysely: createDatabase(config.postgresUrl, { max: Number(process.env.LEARNER_POOL_MAX ?? 20), applicationName: `learner-${config.role}` }).kysely })
  const services = await createSingletonServices(config, { ...local, ...await createPlatformServices(process.env, local, { requiredServices: [] }) })
  // A caller starts each run with its workflow's name written out, `services.workflowService.startWorkflow('<name>', input,
  // { type: 'internal' }, rpc)`: that literal is how the inspector sees who starts the workflow.
  return { services, rpc: rpcService.getContextRPCService(services, {}, false), close: async () => { await services.jobs?.drain(); await stopSingletonServices() } }
}
