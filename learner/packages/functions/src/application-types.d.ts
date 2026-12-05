import type { CoreConfig, CoreServices, CoreSingletonServices, CoreUserSession } from '@pikku/core/types'
import type { LearnerConfig } from './config.js'
import type { LearnerServices } from './services.js'
import type { SimTestWiring } from '@learner/core/lib/learning/learning-sim-experiment.js'
import type { SimTransport } from '@learner/core/lib/learning/learning-sim-model.js'
import type { auth } from './auth.js'
import type { LearnerQueueService, LearnerWorkflowRunService, LearnerWorkflowService } from './runtime/transport.js'

/** The Learner process configuration is the framework config. */
export interface Config extends CoreConfig, LearnerConfig {}

/** The session: identity plus the scopes derived from the owning user (auth.ts sessionForUser). */
export interface UserSession extends CoreUserSession {
  userId: string
  email?: string | null
  scopes: string[]
}

export interface SingletonServices
  extends CoreSingletonServices<Config>,
    Omit<LearnerServices, 'workflowService' | 'workflowRunService' | 'queueService'> {
  workflowService: LearnerWorkflowService
  workflowRunService: LearnerWorkflowRunService
  queueService: LearnerQueueService
  /** Simulated-learner test wiring: the sim tests' worker installs these (test/sim-worker.fixture.ts); never set otherwise. */
  simTransport?: SimTransport
  simTest?: SimTestWiring
  /** Lazy Better Auth factory (auth.ts), injected by the generated pikkuServices wrapper. */
  auth: () => Promise<Awaited<ReturnType<typeof auth>>>
}

export interface Services extends CoreServices<SingletonServices> {}
