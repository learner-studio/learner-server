import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SPEAKING_COACH_EXPERIMENT } from '../../packages/functions/src/functions/learning/learner-desktop.function.js'
import { loadConfig } from '../../packages/functions/src/config.js'
import { encryptParams, growthbookFiles, growthbookNotes, growthbookSettings, LOOPBACK } from './growthbook.js'
import { parseEnv } from './host.js'

const LOCAL = { LEARNER_PUBLIC_API_URL: 'http://127.0.0.1:3010', LEARNER_ADMIN_EMAILS: 'owner@example.org,second@example.org' }
const REMOTE = { ...LOCAL, LEARNER_PUBLIC_API_URL: 'https://learner.example.org/learner-api' }
const OWN = { LEARNER_GROWTHBOOK_URL: 'https://gb.example.org', LEARNER_GROWTHBOOK_API_URL: 'https://gb-api.example.org' }
const with_ = (server: Record<string, string>) => ({ ...server, ...growthbookSettings(server) })
const advertised = (env: Record<string, string>) => loadConfig('api', { DATABASE_URL: 'postgres://x/y', ...env }).endpoints.growthbook

describe('GrowthBook in learner.env', () => {
  test('what the server advertises: loopback on one machine, nothing on a remote one until it has origins of its own', () => {
    expect(advertised(with_(LOCAL))).toEqual(LOOPBACK)
    expect(advertised(with_(REMOTE))).toBeNull()
    expect(advertised(with_({ ...REMOTE, ...OWN }))).toEqual({ app: OWN.LEARNER_GROWTHBOOK_URL, api: OWN.LEARNER_GROWTHBOOK_API_URL })
    // A same-machine server that becomes a remote one stops advertising loopback.
    expect(advertised(with_({ ...with_(LOCAL), LEARNER_PUBLIC_API_URL: REMOTE.LEARNER_PUBLIC_API_URL }))).toBeNull()
    expect(() => growthbookSettings({ ...REMOTE, LEARNER_GROWTHBOOK_URL: 'https://gb.example.org' })).toThrow('set together')
  })

  test('a rerun changes nothing, and two servers share no secret', () => {
    const env = with_(LOCAL)
    expect(with_(env)).toEqual(env)
    expect(env.LEARNER_GROWTHBOOK_READ_KEY).toMatch(/^secret_readonly_[0-9a-f]{64}$/)
    expect(with_(LOCAL).LEARNER_GROWTHBOOK_READ_KEY).not.toBe(env.LEARNER_GROWTHBOOK_READ_KEY!)
  })
})

describe("GrowthBook's own files", () => {
  test('its read-only key is the one the server reads with; a rerun keeps every secret, a new URL changes only the URL', () => {
    const env = with_(LOCAL), first = growthbookFiles(env, { gb: '', owner: '' }), gb = parseEnv(first.gb)
    expect({ key: gb.SECRET_API_KEY, role: gb.SECRET_API_KEY_ROLE, app: gb.APP_ORIGIN, api: gb.API_HOST })
      .toEqual({ key: env.LEARNER_GROWTHBOOK_READ_KEY, role: 'readonly', ...LOOPBACK })
    expect(gb.MONGODB_URI).toContain(gb.MONGO_INITDB_ROOT_PASSWORD!)
    expect(parseEnv(first.owner).GROWTHBOOK_OWNER_EMAIL).toBe('owner@example.org')
    expect(growthbookFiles(env, first)).toEqual(first)
    const moved = parseEnv(growthbookFiles({ ...env, ...OWN }, first).gb)
    expect(moved).toEqual({ ...gb, APP_ORIGIN: OWN.LEARNER_GROWTHBOOK_URL, API_HOST: OWN.LEARNER_GROWTHBOOK_API_URL })
  })

  test('both ports are bound to loopback, MongoDB has none, and the images are pinned', () => {
    const compose = readFileSync(join(import.meta.dir, '../../deploy/growthbook/docker-compose.yml'), 'utf8')
    expect(compose.match(/- "[^"]*:\d+"/g)).toEqual(['- "127.0.0.1:3200:3000"', '- "127.0.0.1:3201:3100"'])
    expect(compose.match(/image: .*/g)!.every((line) => /@sha256:[0-9a-f]{64}/.test(line))).toBe(true)
  })

  test('a remote install says how to reach it, and no note holds a secret', () => {
    const env = with_(REMOTE), notes = growthbookNotes(env).join('\n')
    expect(notes).toContain('ssh -L 3200:127.0.0.1:3200 -L 3201:127.0.0.1:3201')
    expect(notes).not.toContain(env.LEARNER_GROWTHBOOK_READ_KEY!)
  })
})

describe('what GrowthBook is seeded with', () => {
  test("the connection is encrypted as GrowthBook reads it: OpenSSL's answer for the same salt", () => {
    expect(encryptParams({ host: '/run/x' }, 'test-key', Buffer.from('0102030405060708', 'hex'))).toBe('U2FsdGVkX18BAgMEBQYHCKfE0QyPy1Mi9mb5dsTcGfuWr/bkKIMye/cRw8pjJtSK')
  })

  test('everything the experiment refers to is seeded with it', () => {
    const seed = JSON.parse(readFileSync(join(import.meta.dir, '../../deploy/growthbook/speaking-coach.json'), 'utf8'))
    const [experiment] = seed.experiments, [source] = seed.datasources, ids = (name: string) => seed[name].map((d: { id: string }) => d.id)
    expect(experiment.id).toBe(SPEAKING_COACH_EXPERIMENT)
    expect(source.settings.queries.exposure.map((q: { id: string }) => q.id)).toEqual([experiment.exposureQueryId])
    expect(ids('factmetrics')).toEqual(expect.arrayContaining([...experiment.goalMetrics, ...experiment.secondaryMetrics]))
    for (const m of seed.factmetrics) expect(ids('facttables')).toContain(m.numerator.factTableId)
    for (const d of [experiment, ...seed.facttables, ...seed.metrics, ...seed.factmetrics]) expect(d.datasource).toBe(source.id)
  })
})
