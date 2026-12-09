import { LocalVariablesService } from '@pikku/core/services'
import { stopSingletonServices } from '@pikku/core/utils'
import { createDatabase } from '@learner/core/db/handle.js'
import { createLocalServices } from '../.pikku/pikku-local-services.gen.js'
import { createPlatformServices, type PgBossJobs } from '../src/platform-services.js'
import type { Config } from '../src/application-types.js'

/**
 * What `pikku serve` hands `createSingletonServices`, for a test or script that builds the services in-process: the
 * config, then the generated local services on a connection to its database (workflow services included) with the
 * platform module's pg-boss queue over them.
 */
export async function serveInjection(createConfig: (variables: LocalVariablesService) => Promise<Config>) {
  const config = await createConfig(new LocalVariablesService())
  const kysely = createDatabase(config.postgresUrl, { max: Number(process.env.LEARNER_POOL_MAX ?? 20), applicationName: `learner-${config.role}` }).kysely
  const local = await createLocalServices(config, { kysely })
  return [config, { ...local, ...await createPlatformServices(process.env, local, { requiredServices: [] }) }] as const
}

/** What `pikku serve` does on SIGTERM after the app's own hooks: drain pg-boss, then stop every singleton service. */
export async function stopServed(services: { jobs?: PgBossJobs }) {
  await services.jobs?.drain()
  await stopSingletonServices()
}
