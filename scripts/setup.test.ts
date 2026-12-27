import { afterAll, describe, expect, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conflict } from './setup.js'
import { growthbook } from './components/growthbook.js'
import { leftOut } from './components/index.js'
import { parseEnv, portFree } from './components/host.js'
import { settings, unitFile } from './server-install.js'
import { asLines, runSteps, withUndo } from './steps.js'

describe('setup: which answers work together', () => {
  const url = 'https://learner.example.org/learner-api', admin = 'ada@example.org'
  test.each([
    ['server here with its hook', { server: 'local', 'admin-email': admin, hook: 'claude,agy' }, 'linux'],
    ['server on this Mac with its hook', { server: 'local', 'admin-email': admin, hook: 'claude' }, 'darwin'],
    ['server over SSH, nothing here', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin }, 'darwin'],
    ['server over SSH with this machine as its client', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin, 'public-url': url, hook: 'claude', uploader: 'yes' }, 'darwin'],
    ['the Mac features', { server: 'skip', 'mac-features': 'imports,chats' }, 'darwin'],
    ['an existing server', { server: 'existing', 'server-url': url, hook: 'claude', uploader: 'yes' }, 'linux'],
  ] as const)('%s', (_, flags, platform) => expect(conflict(flags, platform)).toBeUndefined())

  test.each([
    ['another user for a server on macOS', { server: 'local', 'admin-email': admin, 'run-as': 'ada' }, 'darwin', 'it runs as you'],
    ['a client of an SSH server with no URL', { server: 'ssh', 'ssh-host': 'box', 'admin-email': admin, hook: 'claude' }, 'linux', '--public-url'],
    ['an uploader beside its own server', { server: 'local', 'admin-email': admin, uploader: 'yes' }, 'linux', 'another machine'],
    ['grading without the embedding model', { server: 'local', 'admin-email': admin, schedules: 'on', 'without-embeddings': true }, 'linux', 'keep it (--with-embeddings'],
    ['a hook without a server', { server: 'skip', hook: 'claude' }, 'linux', 'needs a server'],
    ['an ssh option as the host', { server: 'ssh', 'ssh-host': '-oProxyCommand=x', 'admin-email': admin }, 'linux', 'host name'],
    ['a URL with a password', { server: 'existing', 'server-url': 'https://a:b@h/x' }, 'linux', 'without credentials'],
    ['a Codex hook', { server: 'existing', 'server-url': url, hook: 'codex' }, 'linux', 'no installer yet'],
    ['a code for a server it did not install', { server: 'existing', 'server-url': url, 'approve-code': 'ABCD-EFGH' }, 'linux', 'its web app'],
    ['an option as the code', { server: 'local', 'approve-code': '--yes' }, 'linux', '--approve-code'],
    ['a Mac feature it does not know', { server: 'skip', 'mac-features': 'camera' }, 'darwin', 'takes imports, chats or none'],
    ['Mac features on Linux', { server: 'skip', 'mac-features': 'chats' }, 'linux', 'for a Mac'],
    ['no admin', { server: 'local' }, 'linux', '--admin-email'],
  ] as const)('refuses %s', (_, flags, platform, reason) => expect(conflict(flags, platform)).toContain(reason))
})

test('without a terminal and without --yes it shows the plan and does nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-home-'))
  try {
    const run = Bun.spawnSync(['bun', join(import.meta.dir, 'setup.ts'), '--server', 'existing', '--server-url', 'http://127.0.0.1:9', '--hook', 'claude'], { stdin: 'ignore', env: { ...process.env, HOME: home } })
    expect(run.exitCode).toBe(1)
    expect(run.stdout.toString()).toContain('  - live feedback in Claude Code')
    expect(run.stdout.toString()).not.toContain('doing')
    expect(run.stderr.toString()).toContain('needs --yes')
    expect(readdirSync(home).filter((name) => name !== '.bun')).toEqual([]) // .bun: Bun's own, at any start
  } finally { rmSync(home, { recursive: true, force: true }) }
})

/** Setup against a machine that is a script: `ssh` answers the probe and keeps its state in a folder. */
describe('--json: what the app reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-json-')), bin = join(dir, 'bin'), state = join(dir, 'state'), release = join(dir, 'release')
  for (const d of [bin, state, release]) mkdirSync(d)
  writeFileSync(join(release, 'VERSION'), 'v1\n')
  const facts = (extra: string) => `printf 'os=Linux\\narch=x86_64\\nuid=0\\nhome=/root\\nsystemd=1\\npostgres=1\\ndistro=debian\\nrelease=13\\n'; [ -e "${state}/nodocker" ] || echo docker=1; [ -e "${state}/leftout" ] && printf 'leftout=growthbook\\nparts=embeddings growthbook\\n'; ${extra}`
  writeFileSync(join(bin, 'ssh'), `#!/bin/bash
echo "$*" >> "${state}/asked"
case "\${*: -1}" in
  'sh -s') cat >/dev/null; [ -e "${state}/unknown" ] && { echo 'Host key verification failed.' >&2; exit 255; }; ${facts(`[ -e "${state}/v1" ] && echo 'installed=v1 '; true`)} ;;
  *'install -y -q --no-remove'*docker.io*) rm "${state}/nodocker" ;;
  *tar*) cat >/dev/null ;;
  *'server --admin-email'*--check) [ -e "${state}/v1" ] ;;
  *'server --admin-email'*) echo 'two\nlines' ; if [ -e "${state}/broken" ]; then echo 'noise' >&2; echo 'install: port 3010 is taken' >&2; exit 1; fi; touch "${state}/v1" ;;
  *'approve GONE-0000 --yes') echo 'install: no such code' >&2; exit 1 ;;
  *'approve ABCD-EFGH --yes') echo 'approved my-mac' ;;
esac
`, { mode: 0o755 })
  const setup = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'setup.ts'), '--json', ...args], { stdin: 'ignore', env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` } })
    expect(r.stderr.toString()).toBe('')
    return { code: r.exitCode, lines: r.stdout.toString().trim().split('\n').map((line) => JSON.parse(line)) }
  }
  const ssh = ['--server', 'ssh', '--ssh-host', 'box', '--admin-email', 'ada@example.org', '--release-dir', release]
  const url = 'https://learner.example.org/learner-api'
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('the plan is one object: each step by id, and what to know before agreeing', () => {
    const { code, lines: [plan, ...rest] } = setup('--dry-run', ...ssh, '--public-url', 'http://learner.example.org/api', '--hook', 'claude,agy', '--uploader', 'yes')
    expect(rest).toEqual([])
    expect(plan).toMatchObject({ ok: true, notes: [expect.stringContaining('not encrypted')], grading: { requires: ['embeddings'] } })
    expect(plan.steps.map((s: { id: string }) => s.id)).toEqual(['dependencies', 'copy', 'server', 'reach', 'pair', 'uploader', 'hook-claude', 'hook-agy'])
    for (const step of plan.steps) expect(Object.keys(step)).toEqual(['id', 'title', 'detail'])
    expect(code).toBe(0)
    // Every part stays offered; the server step names only those it will install.
    const without = setup('--dry-run', ...ssh, '--without-embeddings').lines[0]
    expect(without.parts).toEqual(plan.parts)
    expect(plan.parts.map((p: { id: string }) => p.id)).toEqual(['embeddings', 'growthbook'])
    const detail = without.steps.find((s: { id: string }) => s.id === 'server').detail
    expect(detail).toContain('GrowthBook')
    expect(detail).not.toContain('Embeddings')
  })

  test('a machine without Docker: installing it is a step of the plan, before the server; without GrowthBook neither is in it', () => {
    writeFileSync(join(state, 'nodocker'), '')
    const plan = (...args: string[]) => setup('--dry-run', ...ssh, ...args).lines[0].steps.filter((s: { id: string }) => s.id === 'docker' || s.id === 'server')
    const [docker, server] = plan()
    expect([docker.id, docker.detail, server.detail]).toEqual(['docker', expect.stringContaining('docker.io, docker-cli, docker-compose'), expect.stringContaining(`GrowthBook (${growthbook.cost})`)])
    expect(plan('--without-growthbook')).toEqual([{ ...server, detail: expect.not.stringContaining('GrowthBook') }])
    expect(existsSync(join(state, 'nodocker'))).toBe(true)
    expect(setup(...ssh, '--yes').lines).toContainEqual({ event: 'step', id: 'docker', state: 'done', message: '' })
    expect(existsSync(join(state, 'nodocker'))).toBe(false)
    rmSync(join(state, 'v1'))
  })

  test('a part left out before stays out until a flag asks for it, and the plan says what the server has of each', () => {
    writeFileSync(join(state, 'leftout'), '')
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'setup.ts'), '--dry-run', ...ssh], { stdin: 'ignore', env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` } })
    expect(r.stdout.toString()).toContain('GrowthBook stays left out')
    expect(r.stdout.toString()).not.toContain('GrowthBook (')
    const again = setup('--dry-run', ...ssh).lines[0]
    expect(again.notes).toContainEqual(expect.stringContaining('GrowthBook stays left out'))
    expect(again.parts.map((p: { id: string; state: string }) => [p.id, p.state])).toEqual([['embeddings', 'installed'], ['growthbook', 'leftOut']])
    expect(setup('--dry-run', ...ssh, '--with-growthbook').lines[0]).toMatchObject({ ok: true, notes: expect.arrayContaining(['This server was set up without GrowthBook. It is installed now.']) })
    rmSync(join(state, 'leftout'))
    expect(leftOut({}, ['growthbook'])).toEqual(['growthbook'])
    expect(leftOut({ 'with-growthbook': true, 'without-embeddings': true }, ['growthbook'])).toEqual(['embeddings'])
    expect(() => leftOut({ 'with-growthbook': true, 'without-growthbook': true })).toThrow('exclude each other')
  })

  test('a plan that cannot be made says why: answers that do not fit, an unknown flag, a host that refuses', () => {
    writeFileSync(join(state, 'unknown'), '')
    for (const [args, problem] of [[['--server', 'ssh'], '--ssh-host'], [['--nope'], 'nope'], [ssh, 'Host key verification failed']] as const) {
      const { code, lines } = setup('--dry-run', ...args)
      const known = args[0] !== '--nope'
      expect(lines).toEqual([{ ok: false, problem: expect.stringContaining(problem), grading: { requires: ['embeddings'] }, unavailable: [], needs: known ? expect.arrayContaining(['Postgres 17 with pgvector']) : [], base: known ? expect.objectContaining({ name: 'API, worker and web app' }) : null, parts: args[0] === '--nope' ? [] : [expect.objectContaining({ id: 'embeddings' }), expect.objectContaining({ id: 'growthbook' })] }])
      expect(code).toBe(1)
    }
    rmSync(join(state, 'unknown'))
    expect(setup(...ssh).lines).toEqual([{ event: 'result', ok: false, serverUrl: null, problem: expect.stringContaining('--yes') }])
  })

  test('a run is one event per line; a failure ends it with its own words, a rerun goes on, and another changes nothing', () => {
    const run = [...ssh, '--public-url', `${url}/`, '--yes']
    const step = (id: string, state: string, message = '') => ({ event: 'step', id, state, message })
    writeFileSync(join(state, 'broken'), '')
    const failed = setup(...run)
    expect(failed.code).toBe(1)
    expect(failed.lines.filter((l) => l.event === 'step')).toEqual([step('copy', 'start'), step('copy', 'done'), step('server', 'start'), step('server', 'failed', expect.stringMatching(/stopped: install: port 3010 is taken$/))])
    expect(failed.lines).toContainEqual({ event: 'log', line: 'noise' })
    expect(failed.lines.at(-1)).toEqual({ event: 'result', ok: false, serverUrl: url, problem: expect.stringContaining('port 3010 is taken') })

    rmSync(join(state, 'broken'))
    expect(setup(...run).lines.at(-1)).toEqual({ event: 'result', ok: true, serverUrl: url, problem: null })
    const again = setup(...run)
    expect(again.lines).toEqual([step('copy', 'start'), step('copy', 'done', 'already in place'), step('server', 'start'), step('server', 'done', 'already in place'), { event: 'result', ok: true, serverUrl: url, problem: null }])
    expect(readFileSync(join(state, 'asked'), 'utf8').split('\n').filter(Boolean).every((line) => line.startsWith('-o BatchMode=yes -- box '))).toBe(true)
  })

  test('--approve-code approves on the server it installed, over the same connection', () => {
    expect(setup('--server', 'ssh', '--ssh-host', 'box', '--public-url', url, '--approve-code', 'ABCD-EFGH').lines).toEqual([{ event: 'log', line: 'approved my-mac' }, { event: 'result', ok: true, serverUrl: url, problem: null }])
    expect(setup('--server', 'ssh', '--ssh-host', 'box', '--approve-code', 'GONE-0000').lines.at(-1)).toEqual({ event: 'result', ok: false, serverUrl: null, problem: expect.stringContaining('no such code') })
  })
})

test('compiled, it is the hook and the uploader too, and an install wires the copy in ~/.learner/bin', () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-compiled-')), made = join(home, 'app', 'learner-setup'), kept = join(home, '.learner/bin/learner-setup')
  const run = (cmd: string[]) => { const r = Bun.spawnSync(cmd, { cwd: join(import.meta.dir, '..'), stdin: 'ignore', env: { ...process.env, HOME: home } }); return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() } }
  try {
    expect(run([process.execPath, 'run', 'build:setup', `--outfile=${made}`]).code).toBe(0)
    const installed = run([made, 'hook-install', '--server-url', 'http://127.0.0.1:9', '--key-file', '/k.env'])
    expect(installed).toMatchObject({ code: 0, err: '' })
    expect(JSON.parse(installed.out)).toMatchObject({ installed: true, changed: true, command: `${kept} hook` })
    expect(JSON.parse(run([made, 'hook-install']).out)).toMatchObject({ changed: false })
    expect(JSON.parse(run([kept, 'uploader', '--status']).out)).toEqual({ state: 'never-run' })
    expect(JSON.parse(run([made, '--json', '--dry-run', '--server', 'existing', '--server-url', 'http://127.0.0.1:9', '--hook', 'claude']).out).steps[0]).toMatchObject({ id: 'program', detail: expect.stringContaining('Already in place.') })
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 60_000)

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

  test('a component left out adds no settings', () => {
    const flags = { adminEmail: 'ada@example.org' }
    expect(settings(flags, {}, '/root')).toHaveProperty('LEARNER_EMBEDDING_MODEL_DIR')
    expect(settings({ ...flags, without: ['embeddings'] }, {}, '/root')).not.toHaveProperty('LEARNER_EMBEDDING_MODEL_DIR')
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
      const log = asLines((line) => { lines.push(line) })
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
