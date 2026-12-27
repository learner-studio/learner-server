import { expect, test } from 'bun:test'
import { channelName, channels } from './channel'

test('the release candidate is its own app, and only `rc` asks for it', () => {
  expect(channelName('')).toBe('release')
  expect(channelName('rc')).toBe('rc')
  expect(() => channelName('beta')).toThrow('LEARNER_CHANNEL can only be rc, not beta.')
  expect(channels.rc.identifier).toBe(`${channels.release.identifier}.rc`)
  expect(channels.rc.name).toBe(`${channels.release.name} RC`)
  expect(channels.release.config).toEqual([])
  expect(channels.rc.dataFolder).toBe(`${channels.release.dataFolder} RC`)
  expect(channels.rc.keyServices).toEqual(channels.release.keyServices.map((service) => `${service}-rc`))
})
