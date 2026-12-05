import { LocalVariablesService } from '@pikku/core/services'
import { createDatabase } from '@learner/core/db/handle.js'
import type { Config } from '../src/application-types.js'

/** The config and the database connection `pikku serve` would inject, for a test that boots the services in-process. */
export async function localRuntime(createConfig: (variables: LocalVariablesService) => Promise<Config>) {
  const config = await createConfig(new LocalVariablesService())
  return [config, { kysely: createDatabase(config.postgresUrl, { max: config.poolMax, applicationName: `learner-${config.role}` }).kysely }] as const
}
