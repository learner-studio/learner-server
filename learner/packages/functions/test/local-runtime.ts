import { LocalVariablesService } from '@pikku/core/services'
import { createDatabase } from '@learner/core/db/handle.js'
import type { Config } from '../src/application-types.js'
import { fileURLToPath } from 'node:url'
import { type Crashable, spawnCrashable } from '@learner/llm/lib/cli/testing/crash-harness.js'

/** The config and the database connection `pikku serve` would inject, for a test that boots the services in-process. */
export async function localRuntime(createConfig: (variables: LocalVariablesService) => Promise<Config>) {
  const config = await createConfig(new LocalVariablesService())
  return [config, { kysely: createDatabase(config.postgresUrl, { max: Number(process.env.LEARNER_POOL_MAX ?? 20), applicationName: `learner-${config.role}` }).kysely }] as const
}

const PROJECT = fileURLToPath(new URL('../../..', import.meta.url))
/**
 * A learner server process as `bun run start` / `bun run worker` run it (`pikku serve`, the role from
 * LEARNER_RUNTIME_ROLE), on a free port; `extra` is more CLI arguments (a `--platform-services` module).
 */
export const pikkuServe = (env: Record<string, string | undefined>, extra: string[] = []) => spawnCrashable(
  [process.execPath, `${PROJECT}../node_modules/@pikku/cli/dist/bin/pikku.js`, 'serve', '--port', '0', ...extra],
  { cwd: PROJECT, env: { ...process.env, PIKKU_INSPECTOR: 'go', ...env } })
/** The address `pikku serve` printed once it listens. */
export const servedAt = (server: Crashable) => /pikku: ready on http:\/\/localhost:(\d+)/.exec(server.log())?.[1]?.replace(/^/, 'http://127.0.0.1:')
