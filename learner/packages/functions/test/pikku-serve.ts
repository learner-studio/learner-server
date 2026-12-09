import { fileURLToPath } from 'node:url'
import { type Crashable, spawnCrashable } from '@learner/llm/lib/cli/testing/crash-harness.js'

const PROJECT = fileURLToPath(new URL('../../..', import.meta.url))
/**
 * A learner server process as `bun run start` / `bun run worker` run it (`pikku serve`, the role from
 * LEARNER_RUNTIME_ROLE), on a free port, with learner's pg-boss platform module; `extra` is more CLI arguments (a test's own `--platform-services` fixture).
 */
export const pikkuServe = (env: Record<string, string | undefined>, extra: string[] = []) => spawnCrashable(
  [process.execPath, `${PROJECT}../node_modules/@pikku/cli/dist/bin/pikku.js`, 'serve', '--port', '0', '--platform-services=./packages/functions/src/platform-services.ts', ...extra],
  { cwd: PROJECT, env: { ...process.env, PIKKU_INSPECTOR: 'go', ...env } })
/** The address `pikku serve` printed once it listens. */
export const servedAt = (server: Crashable) => /pikku: ready on http:\/\/localhost:(\d+)/.exec(server.log())?.[1]?.replace(/^/, 'http://127.0.0.1:')
