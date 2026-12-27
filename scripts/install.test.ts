import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../packages/functions/src/config.js'
import { mergeEnv } from './components/host.js'
import { render, writeRendered } from './install.js'

const ROOT = join(import.meta.dir, '..')
const envOf = (fragment: string) => Object.fromEntries(fragment.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
/** What the server will advertise once it reads the rendered fragment. */
const advertised = (fragment: string) => loadConfig('api', { DATABASE_URL: 'postgres://x/y', ...envOf(fragment) }).endpoints

describe('install render: the two configurations', () => {
  test('same-machine by default: loopback API, no nginx, and the server reads back what was rendered', () => {
    const { files, topology } = render({ port: 3010 })
    expect(topology).toBe('same-machine')
    expect(Object.keys(files)).toEqual(['learner.env.fragment'])
    expect(advertised(files['learner.env.fragment']![0])).toEqual({ topology: 'same-machine', apiBase: 'http://127.0.0.1:3010', web: null, growthbook: null })
  })

  test('remote ships the exact nginx machine-route file, pointed at the API port', () => {
    const { files, topology } = render({ port: 3019, apiUrl: 'https://learner.example.org/learner-api' })
    expect(topology).toBe('remote')
    expect(files['nginx/learner-api.conf']![0]).toBe(readFileSync(join(ROOT, 'deploy/nginx/learner-api.conf'), 'utf8'))
    expect(files['nginx/learner-upstream.conf']![0]).toContain('server 127.0.0.1:3019;')
    expect(advertised(files['learner.env.fragment']![0])).toEqual({
      topology: 'remote', apiBase: 'https://learner.example.org/learner-api', web: null, growthbook: null,
    })
  })

  test('a bad URL is refused', () => {
    expect(() => render({ port: 3010, apiUrl: 'https://learner.example.org/x?k=1' })).toThrow('LEARNER_PUBLIC_API_URL')
  })
})

describe('install render: files', () => {
  const out = mkdtempSync(join(tmpdir(), 'install-test-'))
  afterAll(() => rmSync(out, { recursive: true, force: true }))

  test('the output directory is readable by its owner only', () => {
    writeRendered(out, render({ port: 3010 }))
    expect(statSync(out).mode & 0o777).toBe(0o700)
  })

  test('mergeEnv replaces only the rendered keys and keeps every other line as it was', () => {
    const before = 'BETTER_AUTH_SECRET=keep\n# comment\nLEARNER_PUBLIC_API_URL=http://old\nOTHER=x'
    expect(mergeEnv(before, { LEARNER_PUBLIC_API_URL: 'https://new', LEARNER_PORT: '3010' }))
      .toBe('BETTER_AUTH_SECRET=keep\n# comment\nLEARNER_PUBLIC_API_URL=https://new\nOTHER=x\nLEARNER_PORT=3010\n')
    expect(mergeEnv('', { A_B: '1' })).toBe('A_B=1\n')
  })
})
