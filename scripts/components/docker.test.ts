import { expect, test } from 'bun:test'
import { dockerPackages, installDocker } from './docker.js'

test('Docker comes from the packages of a distribution whose compose is the plugin, and never replaces another Docker', () => {
  expect(dockerPackages('debian', '13')).toEqual(['docker.io', 'docker-cli', 'docker-compose'])
  expect(dockerPackages('ubuntu', '24.04')).toEqual(['docker.io', 'docker-compose-v2'])
  for (const [id, version] of [['debian', '12'], ['debian', undefined], ['ubuntu', '20.04'], ['fedora', '43'], [undefined, undefined]]) expect(dockerPackages(id, version)).toBeUndefined()
  expect(installDocker(['docker.io']).at(-1)).toContain('install -y -q --no-remove --no-install-recommends docker.io &&')
})
