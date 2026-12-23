import type { PgBoss } from 'pg-boss'
import type { QueueCancellationService } from '@learner/core/runtime/index.js'

/** Cancellation by singleton key, against the same pg-boss instance the queue service sends on. */
export class PgBossCancellation implements QueueCancellationService {
  constructor(private readonly boss: PgBoss) {}
  async findByKey(queueName: string, key: string) {
    return (await this.boss.findJobs(queueName, { key })).map(({ id, state }) => ({ id, state: String(state) }))
  }
  async cancelByKey(queueName: string, key: string) {
    const live = (await this.findByKey(queueName, key)).filter(({ state }) => !['completed', 'failed', 'cancelled'].includes(state))
    if (!live.length) return 0
    const result = (await this.boss.cancel(queueName, live.map(({ id }) => id))) as { affected?: number } | undefined
    return result?.affected ?? live.length
  }
}
