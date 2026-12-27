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
  /** DATABASE_URL, the one database variable: Pikku opens the runtime's database from it (pikku dev / serve, the
   * standalone, `pikku db migrate`), and pg-boss, the advisory locks and the drain use the same. */
  postgresUrl: string
  /** LEARNER_PORT: the port the URLs advertised to clients name. The server binds `--port`, which `bun run start|dev` and
   * the units pass from the same LEARNER_PORT (set it in the caller's environment for the scripts: the shell picks the
   * port before bun reads /etc/learner/learner.env). */
  port: number
  /** Recovery is off for the API; the worker runs it (the runtime starts it after the lifecycle's afterStart), on
   * Pikku's timing (a sweep every 30 s, a run re-driven after 30 s idle) unless LEARNER_WORKFLOW_RECOVERY_MS names
   * another for both: the scenario run does, with its short step lease (scripts/scenarios.ts). */
  workflow?: { recovery?: false | { intervalMs: number; stalledAfterMs: number } }
  /** The built web app, served by the API at / (LEARNER_WEB_DIST). */
  staticMounts: { urlPrefix: string; directory: string; spaFallback: boolean }[]
  /** LEARNER_ADMIN_EMAILS, lowercased. The first is the learner a device key reads mastery for. */
  adminEmails: readonly string[]
  /** Public origin Better Auth issues cookies/redirects for. */
  baseUrl: string
  /** LEARNER_PAIRING_CODE_TTL_SECONDS (default 600): how long a desktop's pairing code stays approvable. */
  pairingCodeTtlSeconds: number
  firecrawlUrl: string
  /** Scheduled jobs are OFF unless explicitly enabled (cutover keeps one owner). */
  schedulesEnabled: boolean
  /** Spool for transcripts uploaded by remote clients (uploadTranscript); read by the same disk ingest. */
  transcriptUploadRoot: string
  /** The `habits` database learner-desktop's habit events and calls land in (GrowthBook's datasource). */
  habitsDatabaseUrl: string | null
  /** Every URL advertised to learner-desktop; see pairing.ts. Invalid settings fail startup. */
  endpoints: PairingEndpoints
}

/** LEARNER_ADMIN_EMAILS, lowercased. */
export const adminEmailsOf = (env: Record<string, string | undefined>) =>
  (env.LEARNER_ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)

export function loadConfig(role: LearnerConfig['role'], env: Record<string, string | undefined> = process.env): LearnerConfig {
  const postgresUrl = env.DATABASE_URL
  if (!postgresUrl) throw new Error('DATABASE_URL is required')
  const port = Number(env.LEARNER_PORT ?? 3010)
  const recoveryMs = Number(env.LEARNER_WORKFLOW_RECOVERY_MS ?? 0)
  return {
    role,
    sim: env.LEARNER_SIM === 'true',
    postgresUrl,
    port,
    ...(role === 'api' ? { workflow: { recovery: false } } : recoveryMs ? { workflow: { recovery: { intervalMs: recoveryMs, stalledAfterMs: recoveryMs } } } : {}),
    staticMounts: env.LEARNER_WEB_DIST ? [{ urlPrefix: '/', directory: env.LEARNER_WEB_DIST, spaFallback: true }] : [],
    adminEmails: adminEmailsOf(env),
    baseUrl: env.LEARNER_BASE_URL ?? `http://127.0.0.1:${port}`,
    pairingCodeTtlSeconds: Number(env.LEARNER_PAIRING_CODE_TTL_SECONDS ?? 600),
    firecrawlUrl: env.FIRECRAWL_API_URL ?? 'http://127.0.0.1:3002',
    schedulesEnabled: env.LEARNER_SCHEDULES_ENABLED === 'true',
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
