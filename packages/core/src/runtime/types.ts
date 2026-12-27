/**
 * The few service shapes core needs that Pikku does not define. Workflows, runs and queues are Pikku's own
 * (`@pikku/core/workflow`, `@pikku/core/queue`); the server (packages/functions) implements the rest.
 */
export interface Logger {
  info(message: unknown, ...rest: unknown[]): void
  warn(message: unknown, ...rest: unknown[]): void
  error(message: unknown, ...rest: unknown[]): void
  debug(message: unknown, ...rest: unknown[]): void
}

export interface Session {
  userId: string
  email?: string | null
  scopes: readonly string[]
  /** A pairing session (device authorization): the client id it was approved for and its Better Auth session id. */
  pairing?: { clientId: string; sessionId: string }
  /** A web session a paired device opened for its owner (createWebSession): that device's client id. */
  webDevice?: string
}

export interface QueueCancellationService {
  findByKey(queueName: string, key: string): Promise<Array<{ id: string; state: string }>>
  cancelByKey(queueName: string, key: string): Promise<number>
}

/** Transaction-scoped Postgres advisory locks keyed by (scope, key). */
export interface LockService {
  withLock<T>(scope: string, key: string, fn: () => Promise<T>): Promise<T>
  tryWithLock<T>(scope: string, key: string, fn: () => Promise<T>): Promise<{ acquired: false } | { acquired: true; value: T }>
}

export interface VariablesService { get<T = unknown>(name: string): T | undefined | Promise<T | undefined> }
export { LocalVariablesService } from './variables.js'
