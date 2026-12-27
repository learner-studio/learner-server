import { describe, expect, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conflict } from './setup.js'
import { parseEnv, portFree } from './components/host.js'
import { settings, unitFile } from './server-install.js'
import { runSteps, withUndo } from './steps.js'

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

test('without a terminal and without --yes it shows the plan and does nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-home-'))
  try {
    const run = Bun.spawnSync(['bun', join(import.meta.dir, 'setup.ts'), '--server', 'existing', '--server-url', 'http://127.0.0.1:9', '--hook', 'claude'], { stdin: 'ignore', env: { ...process.env, HOME: home } })
    expect(run.exitCode).toBe(1)
    expect(run.stdout.toString()).toContain('  - hook: live feedback in Claude Code')
    expect(run.stdout.toString()).not.toContain('doing')
    expect(run.stderr.toString()).toContain('needs --yes')
    expect(readdirSync(home).filter((name) => name !== '.bun')).toEqual([]) // .bun: Bun's own, at any start
  } finally { rmSync(home, { recursive: true, force: true }) }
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

  test('a port that another program holds is not free, on loopback or on every address', async () => {
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const other = createServer().listen(0, host)
      await once(other, 'listening')
      const { port } = other.address() as AddressInfo
      expect(await portFree(port)).toBe(false)
      other.close()
      await once(other, 'close')
      expect(await portFree(port)).toBe(true)
    }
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

describe('withUndo', () => {
  test('success undoes nothing; a failure is undone, and both are reported', async () => {
    let undone = 0
    const undo = async () => { undone++; return 'the old one is back' }
    expect(await withUndo(async () => 7, undo)).toBe(7)
    expect(undone).toBe(0)
    await expect(withUndo(async () => { throw new Error('no start') }, undo)).rejects.toThrow('no start\nthe old one is back')
    await expect(withUndo(async () => { throw new Error('no start') }, async () => { throw new Error('disk full') })).rejects.toThrow('failed too: disk full')
    expect(undone).toBe(1)
  })

  test.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s stops the work first, then undoes it once, and cannot stop the undo', async (name) => {
    const seen: string[] = []
    const listeners = process.listenerCount(name)
    await expect(withUndo(async (signal) => {
      process.kill(process.pid, name)
      for (;;) { await Bun.sleep(5); if (signal.aborted) seen.push('work stopped'); signal.throwIfAborted() }
    }, async () => { process.kill(process.pid, name); await Bun.sleep(20); seen.push('undone'); return 'back' })).rejects.toThrow(`interrupted (${name})\nback`)
    expect(seen).toEqual(['work stopped', 'undone'])
    expect(process.listenerCount(name)).toBe(listeners)
  })
})
