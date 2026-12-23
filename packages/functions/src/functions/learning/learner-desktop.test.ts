import { afterAll, describe, expect, test } from 'bun:test'
import { ServiceUnavailableError } from '@learner/core/runtime/errors.js'
import { getSpeakingCoachDesign, SPEAKING_COACH_EXPERIMENT } from './learner-desktop.function.js'

// The Speaking Coach design over HTTPS RPC, read from a fake GrowthBook: only design fields come back,
// only the read key is sent, and an outage is a prompt 503 that names the cause.
const READ_KEY = 'secret_readonly_fake'
const seen: string[] = []
const fake = Bun.serve({
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    seen.push(`${request.headers.get('authorization')} ${path}`)
    const body: Record<string, unknown> = {
      [`/api/v1/experiments/${SPEAKING_COACH_EXPERIMENT}`]: { experiment: {
        id: SPEAKING_COACH_EXPERIMENT, trackingKey: 'monologue_streak', name: 'Coach', status: 'running', results: 'not design',
        variations: [{ variationId: '0', key: 'baseline', name: 'Toast', description: 'd' }, { variationId: '1', key: 'caw_audio', name: 'Sounds' }],
        phases: [{ name: 'old', dateStarted: '2026-09-12T00:00:00Z' }, { name: 'now', dateStarted: '2026-11-10T15:00:16Z', trafficSplit: [] }],
        settings: { goals: [{ metricId: 'fact__turn' }], secondaryMetrics: [{ metricId: 'met_legacy' }], guardrails: [] } } },
      '/api/v1/fact-metrics/fact__turn': { factMetric: { name: 'Mean turn', numerator: { factTableId: 'ftb_coach' }, denominator: { factTableId: 'ftb_coach' } } },
      '/api/v1/metrics/met_legacy': { metric: { name: 'Legacy' } },
      '/api/v1/fact-tables/ftb_coach': { factTable: { sql: 'SELECT secret', columns: [{ column: 'cue_30' }, { column: 'turn_duration_sec' }, { column: 'gone', deleted: true }] } },
    }
    return body[path] ? Response.json(body[path]) : new Response('no', { status: path.includes('down') ? 500 : 404 })
  },
})
afterAll(() => fake.stop(true))
const config = (lines: string[]) => {
  const env = Object.fromEntries(lines.map((line) => line.split(/=(.*)/s).slice(0, 2)))
  return { growthbookRead: { url: env.LEARNER_GROWTHBOOK_READ_URL.replace(/\/+$/, ''), key: env.LEARNER_GROWTHBOOK_READ_KEY } } as never
}
const read = (services: never) => getSpeakingCoachDesign.func(services, {}, {} as never)

describe('getSpeakingCoachDesign', () => {
  test('returns the design only, read with the read key, and serves the cache after', async () => {
    const services = config([`LEARNER_GROWTHBOOK_READ_KEY=${READ_KEY}`, `LEARNER_GROWTHBOOK_READ_URL=http://127.0.0.1:${fake.port}/`])
    expect(await read(services)).toEqual({
      experimentId: SPEAKING_COACH_EXPERIMENT, trackingKey: 'monologue_streak', name: 'Coach', status: 'running',
      phase: { name: 'now', dateStarted: '2026-11-10T15:00:16Z' },
      variations: [{ key: 'baseline', name: 'Toast', description: 'd' }, { key: 'caw_audio', name: 'Sounds', description: '' }],
      metrics: [{ id: 'fact__turn', name: 'Mean turn', role: 'goal' }, { id: 'met_legacy', name: 'Legacy', role: 'secondary' }],
      variables: ['cue_30', 'turn_duration_sec'],
    })
    expect(seen.every((line) => line.startsWith(`Bearer ${READ_KEY} /api/v1/`))).toBe(true)
    const calls = seen.length
    await read(services)
    expect(seen.length).toBe(calls)
  })

  test('unconfigured, unreachable or failing GrowthBook is a 503 naming the cause', async () => {
    const none = await read(config([`LEARNER_GROWTHBOOK_READ_URL=http://127.0.0.1:${fake.port}`])).then(() => new Error('read succeeded'), (e: Error) => e)
    expect(none.message).toMatch(/no LEARNER_GROWTHBOOK_READ_KEY on the server/)
    const closed = Bun.serve({ port: 0, fetch: () => new Response() })
    const port = closed.port
    closed.stop(true)
    const down = read(config([`LEARNER_GROWTHBOOK_READ_KEY=${READ_KEY}`, `LEARNER_GROWTHBOOK_READ_URL=http://127.0.0.1:${port}`]))
    await expect(down).rejects.toBeInstanceOf(ServiceUnavailableError)
    await expect(down).rejects.toThrow(/did not answer experiments/)
    await expect(read(config([`LEARNER_GROWTHBOOK_READ_KEY=${READ_KEY}`, `LEARNER_GROWTHBOOK_READ_URL=http://127.0.0.1:${fake.port}/down`]))).rejects.toThrow(/HTTP 500/)
  })

  test('a GrowthBook that never answers fails in 5 s instead of hanging, and the failure is answered from cache for 60 s', async () => {
    const hang = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) })
    const hanging = config([`LEARNER_GROWTHBOOK_READ_KEY=${READ_KEY}`, `LEARNER_GROWTHBOOK_READ_URL=http://127.0.0.1:${hang.port}`])
    let started = Date.now()
    await expect(read(hanging)).rejects.toThrow(/no reply in 5 s/)
    expect(Date.now() - started).toBeLessThan(7000)
    started = Date.now()
    await expect(read(hanging)).rejects.toThrow(/no reply in 5 s/)
    expect(Date.now() - started).toBeLessThan(500)
    hang.stop(true)
  }, 10_000)
})
