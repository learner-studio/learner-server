import { afterEach, expect, test } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'

const realFetch = globalThis.fetch
Object.assign(globalThis, { window: globalThis })
const { appCall, forgetSession } = await import('./native')
afterEach(() => { globalThis.fetch = realFetch; forgetSession(); clearMocks() })

test('the app calls its paired server with one owner session, by bearer and without cookies; a 401 opens one new session; unpaired it calls nothing', async () => {
  const sent: { url: string; init: RequestInit }[] = []
  let live = 'token-1', opened = 0, paired = false
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init })
    return new Headers(init.headers).get('authorization') === `Bearer ${live}` ? Response.json({}) : Response.json({ message: 'ended' }, { status: 401 })
  }) as unknown as typeof fetch
  mockIPC((command) => command === 'web_session' && paired
    ? { apiBase: 'https://learner.example.org/learner-api', token: `token-${++opened}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } : null)
  const call = () => appCall('getMasteryProgress', { conceptIds: [] }, { validate: false })

  await expect(call()).rejects.toThrow('not paired')
  expect(sent).toEqual([])

  paired = true
  await Promise.all([call(), call()])
  expect([opened, sent.length]).toEqual([1, 2])
  expect([sent[0]!.url, sent[0]!.init.credentials]).toEqual(['https://learner.example.org/learner-api/rpc/getMasteryProgress', 'omit'])

  live = 'token-2'
  await call()
  live = 'revoked'
  await expect(call()).rejects.toThrow('ended')
  expect([opened, sent.length]).toEqual([3, 6])
})
