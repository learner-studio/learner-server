import type { CoreConfig, CoreServices, CoreSingletonServices, CoreUserSession } from '@pikku/core/types'
import type { LearnerConfig } from './config.js'
import type { LearnerServices } from './services.js'
import type { auth } from './auth.js'
import type { Session } from '@learner/core/runtime/index.js'

/** The Learner process configuration is the framework config. */
export interface Config extends CoreConfig, LearnerConfig {}

/** The session: identity plus the scopes derived from the owning user (auth.ts sessionForUser). */
export interface UserSession extends CoreUserSession {
  userId: string
  email?: string | null
  scopes: string[]
  pairing?: Session['pairing']
  webDevice?: Session['webDevice']
}

export interface SingletonServices
  extends CoreSingletonServices<Config>,
    Omit<LearnerServices, 'workflowService' | 'workflowRunService' | 'queueService'> {
  // Required here: the core declares them optional, and an interface cannot narrow both parents at once.
  workflowService: LearnerServices['workflowService']
  workflowRunService: LearnerServices['workflowRunService']
  queueService: LearnerServices['queueService']
  /** Lazy Better Auth factory (auth.ts), injected by the generated pikkuServices wrapper. */
  auth: () => Promise<Awaited<ReturnType<typeof auth>>>
}

export interface Services extends CoreServices<SingletonServices> {}
