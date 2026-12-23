import { PgBoss } from 'pg-boss'
import { pikkuPlatformServices, pikkuServerLifecycle } from '@pikku/core/lifecycle'
import { PgBossQueueService, PgBossServiceFactory } from '@pikku/queue-pg-boss'
import type { Logger } from '@pikku/core/services'
import { sessionForUser } from './auth.js'
import { adminEmailsOf } from './config.js'
import { PgBossCancellation } from './runtime/queue-cancellation.js'
import type { SingletonServices } from './application-types.js'

/** The worker's queues: started by the lifecycle below; not named `stop`, since the runtime stops every singleton. */
export interface PgBossJobs {
  start(logger: Logger): Promise<void>
  drain(): Promise<void>
}

/**
 * Learner's host queue and session store. The queue is pg-boss on DATABASE_URL, so a queued job or a workflow step survives a restart (the runtime's
 * own queue and scheduler are in memory). Every way learner runs names this module: `--platform-services` for
 * `pikku dev` / `pikku serve` (package.json, scripts/stack.ts) and `--platformServices` for the release build.
 *
 * Every role enqueues; only the worker (LEARNER_RUNTIME_ROLE=learning-worker) consumes, and runs the schedules when
 * LEARNER_SCHEDULES_ENABLED=true. The standalone entry starts `schedulerService` on every role before any lifecycle
 * hook, so its `start` waits for `jobs.start`.
 */
export const createPlatformServices = pikkuPlatformServices<SingletonServices>(async (env, { logger, kysely }) => {
  const role = env.LEARNER_RUNTIME_ROLE ?? 'api'
  const boss = new PgBoss({
    connectionString: env.DATABASE_URL,
    schema: env.LEARNER_PIKKU_PGBOSS_SCHEMA ?? 'learner_pikku_boss',
    max: Number(env.LEARNER_BOSS_POOL_MAX ?? 10),
    application_name: `learner-pikku-boss-${role}`,
  })
  boss.on('error', (error) => logger?.error(`[pg-boss] ${(error as Error).message}`))
  const factory = new PgBossServiceFactory(boss)
  await factory.init()
  const schedulerService = factory.getSchedulerService()
  const startSchedules = schedulerService.start.bind(schedulerService)
  let started = false
  schedulerService.start = async () => { if (started) await startSchedules() }

  const jobs: PgBossJobs = {
    async start(log) {
      if (started || role !== 'learning-worker') return
      started = true
      // The framework logs a worker that fails to register and skips it; a worker missing a queue must not boot
      // (the unit exits non-zero and systemd restarts it), so every error it reports while registering fails the start.
      const failures: unknown[] = []
      const registering = Object.assign(Object.create(log) as typeof log, { error: (...args: unknown[]) => { failures.push(args); log.error(...(args as [string])) } })
      const registered = await factory.getQueueWorkers().registerQueues(registering)
      if (failures.length) throw new Error(`[jobs] ${failures.length} queue worker(s) failed to register; see the errors above`)
      log.info(`[jobs] ${Object.keys(registered).length} queue worker(s) registered`)
      if (env.LEARNER_SCHEDULES_ENABLED === 'true') await schedulerService.start()
      else log.info('[jobs] schedules disabled (set LEARNER_SCHEDULES_ENABLED=true to run them)')
    },
    // SIGTERM: pg-boss's graceful stop (30 s, under the unit's TimeoutStopSec=60). A step still running at the end is
    // handed off, not lost (docs/operations/restart-safety.md). The schedules unschedule through boss, so they go first.
    async drain() {
      await schedulerService.stop().catch(() => undefined)
      await boss.stop().catch(() => undefined)
    },
  }
  // Steps, queue jobs and schedules run as the user that owns the run or job.
  const sessionStore: SingletonServices['sessionStore'] = {
    get: async (userId: string) => {
      if (!kysely) throw new Error('kysely service was not injected by the runtime (pikku dev / serve)')
      const session = await sessionForUser(kysely, { adminEmails: adminEmailsOf(env) }, userId)
      return session ? { ...session, scopes: [...session.scopes] } : undefined
    },
    set: async () => {},
    clear: async () => {},
  }
  return { queueService: new PgBossQueueService(boss), schedulerService, queueCancellationService: new PgBossCancellation(boss), jobs, sessionStore }
})

/**
 * Around the app's lifecycle (lifecycle.ts): the queues start after the app's `beforeStart` (the worker's fence and
 * step repair) and drain after its `beforeStop`, before its `afterStop` releases the fence.
 */
export const serverLifecycle = pikkuServerLifecycle<SingletonServices>({
  afterStart: ({ jobs, logger }) => jobs.start(logger),
  beforeStop: ({ jobs }) => jobs.drain(),
})
