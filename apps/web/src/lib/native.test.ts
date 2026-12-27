import { afterEach, expect, test } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'

const realFetch = globalThis.fetch
Object.assign(globalThis, { window: globalThis })
const { appCall, forgetServer } = await import('./native')
afterEach(() => { globalThis.fetch = realFetch; forgetServer(); clearMocks() })

test('the app calls the server it is paired with, by device key and without cookies; unpaired it calls nothing', async () => {
  const sent: { url: string; init: RequestInit }[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => { sent.push({ url, init }); return Response.json({}) }) as unknown as typeof fetch
  let server: unknown = null
  mockIPC((command) => command === 'paired_server' ? server : undefined)

  await expect(appCall('getMasteryProgress', { conceptIds: [] }, { validate: false })).rejects.toThrow('not paired')
  expect(sent).toEqual([])

  server = { apiUrl: 'https://learner.example.org/learner-api', clientId: 'my-mac', deviceKey: 'k-test' }
  await appCall('getMasteryProgress', { conceptIds: [] }, { validate: false })
  expect(sent[0]!.url).toBe('https://learner.example.org/learner-api/rpc/getMasteryProgress')
  expect(sent[0]!.init.credentials).toBe('omit')
  expect(new Headers(sent[0]!.init.headers).get('x-api-key')).toBe('k-test')
})
