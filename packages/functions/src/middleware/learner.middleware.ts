import { pikkuState } from '@pikku/core/state'
import type { PikkuWire } from '@pikku/core/types'
import { betterAuthSession } from '@pikku/better-auth'
import { cors, pikkuMiddleware } from '#pikku/middleware'
import { READAI_WEBHOOK_TEST_HEADER } from '@learner/contract'
import { getCurrentCliScope } from '@learner/llm/lib/cli/cli-observer-registry.js'
import { withCliTelemetry } from '@learner/llm/lib/cli/cli-telemetry.js'
import { deviceWebSession, pairingSession, sessionForUser } from '../auth.js'
import { ForbiddenError, RpcNotFoundError, UnauthorizedError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import type { SingletonServices } from '../application-types.js'

/**
 * Learner's runtime rules as Pikku middleware (wirings/middleware.wiring.ts):
 *
 *   appOrigins      HTTP '*' CORS for the Learner app's own pages, outermost
 *   learnerSession  global   the session of the OWNING USER (`sessionForUser`), never the key's or Better Auth's own;
 *                            a pairing session's is confined to the key exchange (`pairingSession`), and a web session a
 *                            device opened ends with that device's key (`deviceWebSession`)
 *   learnerCallScope global  the model-call telemetry scope and the crash-test fault pause, around every function
 *   externalAccess  HTTP '*' what Pikku does not judge itself for the function a route or /rpc reaches: an
 *                            unexposed, unknown or workflow name is not found, and a confined credential is refused
 *
 * Steps, queue jobs and schedules get their session from `sessionStore` (services.ts), also `sessionForUser`.
 * Pikku checks a function's session (pikkuFunc) and `scopes` on every call, internal ones included.
 */

/**
 * The runtime's own entry points, outside the Learner function rules: the health route, and Pikku's scaffold routes
 * (tagged 'pikku'). Read from the HTTP route meta: Pikku strips `tags` from the runtime FUNCTION meta
 * (@pikku/cli strip-verbose-meta.js), but keeps them on routes.
 */
// Built once, at the first request (the route meta is not loaded when this module is).
let openFunctions: Set<string> | undefined
const isOpen = (name: string) => (openFunctions ??= new Set(['learnerHealth', ...Object.values(pikkuState(null, 'http', 'meta') ?? {})
  .flatMap((byRoute) => Object.values(byRoute ?? {})).filter((route) => route.tags?.includes('pikku')).map((route) => route.pikkuFuncId)])).has(name)

/**
 * Scopes that confine their holder (docs/specs/server-desktop-pairing.md, "Confined credentials"): a session holding
 * one reaches only functions that require a scope, and Pikku admits it only where it holds that scope
 * (wirings/middleware.wiring.ts). Every function without `scopes`, including any added later, refuses it.
 */
export const CONFINED_SCOPES: readonly string[] = ['ci-mint', 'device:test', 'pairing']

/** The external access rules Pikku leaves to the app, from Pikku's own function meta. */
export function checkAccess(name: string, via: 'rpc' | 'route', session: Pick<Session, 'scopes'> | undefined): void {
  const meta = pikkuState(null, 'function', 'meta')[name]
  if (!meta || meta.funcWrapper === 'pikkuWorkflowFunc' || (via === 'rpc' && !meta.expose)) throw new RpcNotFoundError(name)
  const held = CONFINED_SCOPES.find((s) => session?.scopes.includes(s))
  if (held && !meta.scopes?.length) throw new ForbiddenError(`A ${held} credential cannot call ${name}`)
}

/**
 * The Learner app's bundled pages (apps/web/src-tauri) call their paired server from Tauri's own origins, with the
 * owner session their device opened as a bearer (createWebSession). No credentials: a cookie never works cross-origin. Outermost, so a 401 from the session
 * middleware still reaches the page as a 401 and not as a network error.
 */
export const appOrigins = pikkuMiddleware({
  priority: 'highest',
  func: cors({ origin: ['tauri://localhost', 'http://tauri.localhost'], methods: ['POST'], headers: ['Content-Type', 'Authorization', READAI_WEBHOOK_TEST_HEADER] }),
})

const liveSession = async ({ getSession, session }: Pick<PikkuWire, 'getSession' | 'session'>) =>
  ((await getSession?.()) ?? session) as Session | undefined

/**
 * HTTP middleware on every route ('*'), so it runs once per request, on the function the route wires, and never
 * on the calls that function makes. /rpc/:rpcName is judged by the function it names (the 'rpc' rules, so an
 * unexposed, unknown or versioned name is not found); every other route by its own function (the 'route'
 * rules). Runs after the session middleware and before input validation.
 */
export const externalAccess = pikkuMiddleware({
  priority: 'lowest',
  func: async (_services, { functionId, http, getSession, session }, next) => {
    const name = functionId!
    const [target, via] = name === 'rpcCaller' ? [String(http?.request?.params().rpcName), 'rpc' as const] : [name, 'route' as const]
    if (via === 'rpc' || !isOpen(name)) checkAccess(target, via, await liveSession({ getSession, session }))
    return next()
  },
})

/**
 * Better Auth resolves the credential (cookie, bearer or `x-api-key`) to its user; the session is that user's
 * Learner session. A valid credential whose user has none (a revoked or expired test device) is refused rather
 * than served anonymously. Registered at the default priority, so the scaffold's own `betterAuthSession`
 * (priority 'lowest') finds the session set and stands down.
 */
export const learnerSession = betterAuthSession({
  mapSession: async (result, services) => {
    const { kysely, config } = services as unknown as SingletonServices
    const session = pairingSession(result as Parameters<typeof pairingSession>[0])
      ?? await deviceWebSession(kysely, config, result as Parameters<typeof deviceWebSession>[2]) ?? await sessionForUser(kysely, config, result.user.id)
    if (!session) throw new UnauthorizedError('Authentication required')
    return { ...session, scopes: [...session.scopes] }
  },
})

type CallWire = Pick<PikkuWire, 'workflowStep' | 'traceId'>

/**
 * Every model call under the outermost function carries who made it: the function (label), the workflow run
 * (Langfuse session) and Pikku's trace id. A nested call keeps the scope it runs in, so the label is the step's
 * function, except a step of another run: a durable child a queue job runs inline opens its own scope, or its
 * calls lose the run. The sink is a no-op: the scope's context is what the generation records read.
 */
export async function withCallScope<T>(name: string, wire: CallWire, userId: string | undefined, logger: SingletonServices['logger'], body: () => Promise<T>): Promise<T> {
  const step = wire.workflowStep
  const scope = getCurrentCliScope()
  const nested = scope && (!step || (scope.context as { jobId?: string } | undefined)?.jobId === step.runId)
  const output = nested ? await body() : await withCliTelemetry({
    label: name, traceId: wire.traceId, userId, logger, ...(step ? { jobId: step.runId } : {}),
  }, body, () => undefined)
  if (step) await faultPause(name, logger, step.runId)
  return output
}

export const learnerCallScope = pikkuMiddleware(async ({ logger }, { functionId, getSession, session, pikkuUserId, queue, workflow, workflowStep, traceId }, next) => {
  const name = functionId!
  if (isOpen(name) || name === 'rpcCaller') return next()
  // Middleware runs before Pikku resolves the owner (function-runner resolveSession), so read it as Pikku does.
  const userId = (await liveSession({ getSession, session }))?.userId ?? pikkuUserId ?? queue?.pikkuUserId ?? workflow?.pikkuUserId
  return withCallScope(name, { workflowStep, traceId }, userId, logger, next)
})

/**
 * Fault injection for the crash/resume smoke:
 * `LEARNER_FAULT_PAUSE_AFTER_STEP_RPC="<function name>:<ms>"`. It holds a
 * workflow step after its body returned, before the framework records the
 * result, so a `kill -9` lands after the step's side effects but before its
 * checkpoint, and the resumed run must replay the step idempotently.
 */
async function faultPause(name: string, logger: SingletonServices['logger'], runId: string) {
  const pause = process.env.LEARNER_FAULT_PAUSE_AFTER_STEP_RPC
  if (!pause) return
  const at = pause.lastIndexOf(':')
  if (pause.slice(0, at) !== name) return
  const ms = Number(pause.slice(at + 1))
  logger.info({ event: 'workflow-step-pause', runId, rpcName: name, ms })
  await new Promise((resolve) => setTimeout(resolve, ms))
}
