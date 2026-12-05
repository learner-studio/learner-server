import { pikkuConfig } from '#pikku/setup'
import { LocalVariablesService } from '@pikku/core/services'
import { runtimeRole } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { resolveEndpoints, type PairingEndpoints } from './pairing.js'

/**
 * Process configuration, read from Pikku's variables service (the process
 * environment, loaded from /etc/learner/*.env). Secrets are not config: they
 * are read through `secrets` where they are used (auth.ts).
 */
export interface LearnerConfig {
  role: 'api' | 'learning-worker'
  /** LEARNER_SIM=true: the sim worker, on learner_sim (sim-environment.ts, lifecycle.ts). */
  sim: boolean
  /** Pikku opens the database from this (pikku dev / serve, `pikku db migrate`). */
  postgresUrl: string
  /** The pool of an in-process test runtime (test/local-runtime.ts); `pikku dev`/`serve` and the standalone open their own. */
  poolMax: number
  bossPoolMax: number
  /** The port the URLs advertised to clients name; the server binds the one it is given (`--port`, PORT). */
  port: number
  /** Recovery is off for the API; the worker runs it (the runtime starts it after the lifecycle's afterStart). */
  workflow?: { recovery?: false }
  /** The built web app, served by the API at / (LEARNER_WEB_DIST). */
  staticMounts: { urlPrefix: string; directory: string; spaFallback: boolean }[]
  /** LEARNER_ADMIN_EMAILS, lowercased. The first is the learner a device key reads mastery for. */
  adminEmails: readonly string[]
  /** Public origin Better Auth issues cookies/redirects for. */
  baseUrl: string
  firecrawlUrl: string
  typesafeEnvFile: string
  /** KEY=VALUE file with LEARNER_GROWTHBOOK_READ_KEY (a GrowthBook `readonly` API key) and optional LEARNER_GROWTHBOOK_READ_URL. */
  growthbookReadEnvFile: string
  /** Scheduled jobs are OFF unless explicitly enabled (cutover keeps one owner). */
  schedulesEnabled: boolean
  /** Web build served by the API (apps/web/dist), when present. */
  webDist: string | null
  /** Spool for transcripts uploaded by remote clients (uploadTranscript); read by the same disk ingest. */
  transcriptUploadRoot: string
  /** The `habits` database learner-desktop's habit events and calls land in (GrowthBook's datasource). */
  habitsDatabaseUrl: string | null
  /** Every URL advertised to learner-desktop; see pairing.ts. Invalid settings fail startup. */
  endpoints: PairingEndpoints
}

export function loadConfig(role: LearnerConfig['role'], env: Record<string, string | undefined> = process.env): LearnerConfig {
  const postgresUrl = env.LEARNER_DATABASE_URL ?? env.DATABASE_URL
  if (!postgresUrl) throw new Error('LEARNER_DATABASE_URL is required')
  const port = Number(env.LEARNER_PORT ?? 3010)
  return {
    role,
    sim: env.LEARNER_SIM === 'true',
    postgresUrl,
    poolMax: Number(env.LEARNER_POOL_MAX ?? 20),
    bossPoolMax: Number(env.LEARNER_BOSS_POOL_MAX ?? 10),
    port,
    ...(role === 'api' ? { workflow: { recovery: false } } : {}),
    staticMounts: env.LEARNER_WEB_DIST ? [{ urlPrefix: '/', directory: env.LEARNER_WEB_DIST, spaFallback: true }] : [],
    adminEmails: (env.LEARNER_ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    baseUrl: env.LEARNER_BASE_URL ?? `http://127.0.0.1:${port}`,
    firecrawlUrl: env.FIRECRAWL_API_URL ?? 'http://127.0.0.1:3002',
    typesafeEnvFile: env.LEARNER_TYPESAFE_ENV_FILE ?? '/etc/learner/typesafe.env',
    growthbookReadEnvFile: env.LEARNER_GROWTHBOOK_READ_ENV_FILE ?? '/etc/learner/growthbook-read.env',
    schedulesEnabled: env.LEARNER_SCHEDULES_ENABLED === 'true',
    webDist: env.LEARNER_WEB_DIST ?? null,
    transcriptUploadRoot: env.LEARNER_TRANSCRIPT_UPLOAD_ROOT ?? '/var/lib/learner/transcript-uploads',
    habitsDatabaseUrl: env.LEARNER_HABITS_DATABASE_URL ?? null,
    endpoints: resolveEndpoints({
      port, publicApiUrl: env.LEARNER_PUBLIC_API_URL, webUrl: env.LEARNER_WEB_URL, servesWeb: Boolean(env.LEARNER_WEB_DIST),
      growthbookUrl: env.LEARNER_GROWTHBOOK_URL, growthbookApiUrl: env.LEARNER_GROWTHBOOK_API_URL,
    }),
  }
}

/**
 * The config of this process's role (LEARNER_RUNTIME_ROLE), from the variables service (the standalone build passes
 * none: the process environment). The sim worker's environment is set here, before the runtime opens DATABASE_URL.
 */
export const createConfig = pikkuConfig(async (variables = new LocalVariablesService()) => {
  const env = variables.getAll() as Record<string, string | undefined>
  if (env.LEARNER_SIM !== 'true') return loadConfig(runtimeRole(), env)
  await (await import('./sim-environment.js')).simEnvironment()
  return loadConfig(runtimeRole(), process.env)
})
