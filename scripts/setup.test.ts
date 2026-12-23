import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conflict } from './setup.js'
import { parseEnv, settings, unitFile } from './server-install.js'
import { runSteps } from './steps.js'

describe('setup: which answers work together', () => {
  const url = 'https://learner.example.org/learner-api', admin = 'ada@example.org'
  test.each([
    ['server here with its hook', { server: 'local', 'admin-email': admin, hook: 'claude,agy' }, 'linux'],
    ['server over SSH, nothing here', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin }, 'darwin'],
    ['server over SSH with this machine as its client', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin, 'public-url': url, hook: 'claude', uploader: 'yes' }, 'darwin'],
    ['an existing server', { server: 'existing', 'server-url': url, hook: 'claude', uploader: 'yes' }, 'linux'],
    ['the desktop app alone on a Mac', { server: 'skip', desktop: 'local' }, 'darwin'],
  ] as const)('%s', (_, flags, platform) => expect(conflict(flags, platform)).toBeUndefined())

  test.each([
    ['a server on macOS', { server: 'local', 'admin-email': admin }, 'darwin', 'Linux only'],
    ['the desktop app on Linux', { server: 'skip', desktop: 'local' }, 'linux', 'ALL-229'],
    ['a client of an SSH server with no URL', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin, hook: 'claude' }, 'linux', '--public-url'],
    ['an uploader beside its own server', { server: 'local', 'admin-email': admin, uploader: 'yes' }, 'linux', 'another machine'],
    ['a hook without a server', { server: 'skip', hook: 'claude' }, 'linux', 'needs a server'],
    ['an ssh option as the host', { server: 'ssh', 'ssh-host': '-oProxyCommand=x', 'admin-email': admin }, 'linux', 'host name'],
    ['a URL with a password', { server: 'existing', 'server-url': 'https://a:b@h/x' }, 'linux', 'without credentials'],
    ['a Codex hook', { server: 'existing', 'server-url': url, hook: 'codex' }, 'linux', 'no installer yet'],
    ['no admin', { server: 'local' }, 'linux', '--admin-email'],
  ] as const)('refuses %s', (_, flags, platform, reason) => expect(conflict(flags, platform)).toContain(reason))
})

describe('server install: settings and units', () => {
  test('a rerun without flags keeps every setting, and makes no second secret', () => {
    const first = settings({ adminEmail: 'ada@example.org', apiUrl: 'https://learner.example.org/learner-api', schedules: true }, {}, '/home/ada')
    expect(first).toMatchObject({ LEARNER_PORT: '3010', LEARNER_PUBLIC_API_URL: 'https://learner.example.org/learner-api', LEARNER_SCHEDULES_ENABLED: 'true', LEARNING_ANTHROPIC_LOG_ROOT: '/home/ada/.claude/projects' })
    expect(first.BETTER_AUTH_SECRET).toMatch(/^[0-9a-f]{64}$/)
    expect({ ...first, ...settings({}, first, '/home/ada') }).toEqual(first)
    // A new port moves a loopback URL with it, and leaves a public one alone.
    expect(settings({ port: 3022 }, first, '/home/ada')).toMatchObject({ LEARNER_PORT: '3022', LEARNER_PUBLIC_API_URL: 'https://learner.example.org/learner-api' })
    const local = settings({ adminEmail: 'ada@example.org' }, {}, '/home/ada')
    expect(settings({ port: 3022 }, local, '/home/ada').LEARNER_PUBLIC_API_URL).toBe('http://127.0.0.1:3022')
    expect(() => settings({}, {}, '/root')).toThrow('--admin-email')
  })

  test('both units run the one binary as the chosen user, on loopback, and name no secret', () => {
    const o = { user: 'ada', home: '/home/ada', port: '3019', version: 'abc' }
    const api = unitFile('learner-api', o), worker = unitFile('learner-worker', o)
    for (const unit of [api, worker]) {
      expect(unit).toContain('ExecStart=/opt/learner/current/learner\n')
      expect(unit).toContain('User=ada\n')
      expect(unit).toContain('Environment=HOST=127.0.0.1\n')
      expect(unit).not.toMatch(/SECRET|DATABASE_URL|API_KEY/)
    }
    expect(api).toContain('Environment=PORT=3019\n')
    expect(worker).toContain('Environment=LEARNER_RUNTIME_ROLE=learning-worker\n')
    // Only root may start a model call in its own systemd scope.
    expect(worker).not.toContain('LEARNER_LLM_CHILD_SCOPE')
    expect(unitFile('learner-worker', { ...o, user: 'root' })).toContain('LEARNER_LLM_CHILD_SCOPE=systemd-run')
  })

  test('parseEnv reads what systemd reads', () => expect(parseEnv('A=1\n# B=2\nC="x=y"\n')).toEqual({ A: '1', C: 'x=y' }))
})

describe('steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'steps-test-')), file = join(dir, 'made')
  const step = { title: 'make the file', ok: () => existsSync(file), run: () => writeFileSync(file, '') }
  test('check and dry-run change nothing; apply does it once; a step that did not take effect fails', async () => {
    try {
      const lines: string[] = []
      const log = (line: string) => { lines.push(line) }
      expect(await runSteps([step], 'check', log)).toBe(1)
      expect(await runSteps([step], 'dry-run', log)).toBe(1)
      expect(existsSync(file)).toBe(false)
      expect(await runSteps([step], 'apply', log)).toBe(1)
      expect(await runSteps([step], 'apply', log)).toBe(0)
      expect(lines.map((l) => l.trim().split(/ {2,}| make/)[0])).toEqual(['MISSING', 'would do', 'doing', 'done', 'ok'])
      await expect(runSteps([{ ...step, ok: () => false }], 'apply', log)).rejects.toThrow('still not in place')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
