// Check 10 of e2e-desktop.ts: the app's first-run setup wizard, driven as a person would (its real buttons and fields),
// against the runner's throwaway server. The setup tool is apps/web/src-tauri/scripts/fake-learner-setup.ts, which speaks the
// contract and installs nothing. Alone: `bun run e2e:wizard`.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { App, Person, decide } from './e2e-desktop.js'
import { growthbook } from './components/growthbook.js'
import { ROOT, until } from './stack.js'

interface Runner {
  check: (name: string, body: () => Promise<string | void>) => Promise<void>
  newApp: (name: string, env: Record<string, string>) => App
  admin: Person
  decide: typeof decide
  device: (clientId: string) => Promise<{ liveKeys: number } | undefined>
  base: string
  work: string
}
interface Seen { screen: string; error: string; work: string; problem: string; steps: string[]; next: string; nextDisabled: boolean; approval: string; home: boolean }
const FIND = `const $ = (id) => document.querySelector('[data-testid="' + id + '"]') ?? [...document.querySelectorAll('label[for]')].find((l) => l.textContent.startsWith(id))?.control; `
const SEEN = `${FIND} return { screen: $('setup') ? $('setup').dataset.screen : $('learner-shell') ? 'done' : '', error: $('setup-error')?.textContent ?? '',
  work: $('setup-work')?.dataset.state ?? '', problem: $('setup-problem')?.textContent ?? '', steps: [...document.querySelectorAll('[data-testid="setup-step"]')].map((li) => li.dataset.stepId + ':' + li.dataset.state),
  next: $('setup-next')?.textContent ?? '', nextDisabled: Boolean($('setup-next')?.disabled), approval: $('setup-approve') ? 'failed' : '', home: Boolean($('learner-shell')) }`
function must(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }

export async function wizardChecks({ check, newApp, admin, decide, device, base, work }: Runner) {
  /** One app with its own fake setup tool. */
  const launch = (name: string) => {
    const dir = join(work, 'setup', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'server.json'), JSON.stringify({ serverUrl: base, admin }), { mode: 0o600 })
    const app = newApp(name, { LEARNER_CLIENT_ID: name, LEARNER_SETUP_BIN: join(ROOT, 'apps/web/src-tauri/scripts/fake-learner-setup.ts'), FAKE_SETUP_DIR: dir })
    const lines = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
    const seen = () => app.run(SEEN) as Promise<Seen>
    const wait = async (what: string, probe: (s: Seen) => unknown) => {
      let last: Seen | undefined
      return until(`${name}: ${what}`, 60_000, async () => { last = await seen(); return probe(last) ? last : undefined })
        .catch((error: Error) => { throw new Error(`${error.message} (last: ${JSON.stringify(last)})`) })
    }
    const at = (screen: string) => wait(`the ${screen} screen`, (s) => s.screen === screen)
    /** Click a control that a person could: visible and enabled. */
    const click = async (id: string) => {
      const done = await app.run(`${FIND} const e = $(arguments[0]); if (!e || !e.offsetParent || e.disabled) return false; e.click(); return true`, id)
      must(done, `#${id} cannot be clicked`)
    }
    const type = async (id: string, value: string) => {
      const done = await app.run(`${FIND} const e = $(arguments[0]); if (!e || !e.offsetParent || e.disabled) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, arguments[1]); e.dispatchEvent(new Event('input', { bubbles: true })); return true`, id, value)
      must(done, `#${id} cannot be filled in`)
    }
    const shot = async (label: string) => {
      if (!process.env.E2E_SHOTS) return
      mkdirSync(process.env.E2E_SHOTS, { recursive: true })
      await app.shoot(join(process.env.E2E_SHOTS, `${name}-${label}.png`))
    }
    const paired = async () => {
      await app.until('paired, ok, green, on the main view', 90_000, (v) => v.pair === 'paired' && v.pairingState === 'ok' && v.health === 'green')
      must((await wait('the main view', (s) => s.home)).screen === 'done', 'the wizard is still open')
      // The page's own session, opened by Rust with the device key: the header names the device.
      await until(`${name}: the page to sign in`, 30_000, () => app.run(`${FIND} return $('learner-header')?.textContent.includes(arguments[0])`, name))
      const d = await until('the device on the server', 30_000, () => device(name))
      must(d.liveKeys === 1, `${d.liveKeys} live keys`)
    }
    const control = (file: string, text?: string) => (text === undefined ? rmSync(join(dir, file)) : writeFileSync(join(dir, file), text))
    return { app, dir, lines, seen, wait, at, click, type, shot, paired, control }
  }
  const same = (a: unknown, b: unknown, what: string) => must(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)

  const ssh = launch('wizard-ssh')
  const FLAGS = ['--server', 'ssh', '--ssh-host', 'me@server.example.org', '--admin-email', 'admin@example.org', '--public-url', base, '--schedules', 'on', '--hook', 'none', '--uploader', 'no', '--without-growthbook', '--with-embeddings']
  await check('first launch opens the wizard with "over SSH" chosen; a missing answer is told, not taken', async () => {
    await ssh.app.open()
    await ssh.at('server')
    must(await ssh.app.run(`${FIND} return $('setup-server-ssh').checked`), 'over SSH is not the default')
    await until('what each choice needs', 10_000, () => ssh.app.run(`${FIND} return $('setup-server-ssh-note').textContent.includes('Needs: Linux with systemd')`))
    await ssh.shot('1-server')
    await ssh.click('setup-next')
    await ssh.at('details')
    await until('the optional part and its cost', 10_000, () => ssh.app.run('return document.body.textContent.includes(arguments[0])', growthbook.cost))
    await ssh.click('setup-next')
    const s = await ssh.wait('the missing SSH host', (s) => s.error)
    must(s.screen === 'details' && /SSH host/.test(s.error), JSON.stringify(s))
    return `"${s.error}"`
  })
  await check('killed on a later screen, the app reopens there with the answers', async () => {
    await ssh.type('setup-ssh-host', 'me@server.example.org')
    await ssh.type('setup-admin-email', 'admin@example.org')
    await ssh.type('setup-public-url', base)
    await ssh.click('Grade past sessions in the background')
    await ssh.click('GrowthBook')
    await ssh.shot('2-details')
    await ssh.click('setup-next')
    await ssh.at('machine')
    await ssh.app.close('SIGKILL')
    await ssh.app.open()
    await ssh.at('machine')
    await ssh.shot('3-machine')
    await ssh.click('setup-back')
    await ssh.at('details')
    must(await ssh.app.run(`${FIND} return $('setup-ssh-host').value`) === 'me@server.example.org', 'the SSH host was lost')
    await ssh.click('setup-next')
    await ssh.at('machine')
    return 'machine screen, SSH host kept'
  })
  await check('the review shows the plan and changes nothing; a failed step shows its message and Try again', async () => {
    await ssh.click('setup-next')
    const plan = await ssh.wait('the plan', (s) => s.screen === 'review' && s.work === 'ready')
    same(plan.steps, ['release:', 'server:', 'components:'], 'the plan')
    same(ssh.lines('calls.jsonl').at(-1), ['--json', '--dry-run', ...FLAGS], 'the dry run\'s flags')
    must(ssh.lines('finished.jsonl').length === 0, 'the review ran a step')
    await ssh.shot('4-review')
    ssh.control('fail-server', 'Postgres 17 is not running there. Install it: sudo apt install postgresql')
    await ssh.click('setup-next')
    const s = await ssh.wait('the failure', (s) => s.work === 'failed')
    must(s.problem.includes('Postgres 17 is not running') && s.next === 'Try again', JSON.stringify(s))
    same(s.steps, ['release:done', 'server:failed', 'components:'], 'the steps')
    await ssh.shot('5-failed')
    return `"${s.problem}"`
  })
  await check('Try again, then a SIGKILL during the install: the relaunched app goes on by itself, and the old setup is gone', async () => {
    ssh.control('fail-server'); ssh.control('hold-components', '')
    await ssh.click('setup-next')
    await ssh.wait('the held step', (s) => s.steps.includes('components:start'))
    await ssh.shot('6-running')
    const calls = ssh.lines('calls.jsonl').length
    await ssh.app.close('SIGKILL')
    ssh.control('fail-approve', 'the connection to the server was lost')
    await ssh.app.open()
    await ssh.wait('the install running again', (s) => s.screen === 'review' && s.steps.includes('components:start'))
    same(ssh.lines('calls.jsonl').slice(calls).filter((c) => c.includes('--admin-email')).map((c) => c[1]), ['--dry-run', '--yes'], 'the calls after the relaunch')
    ssh.control('hold-components')
    await ssh.at('pair')
    // Had the killed app's setup lived on, it would have finished this step too.
    same(ssh.lines('finished.jsonl').filter((s) => s === 'components'), ['components'], 'finished installs')
    return 'resumed with no click'
  })
  await check('the app approves its own code on the server it installed; a failed approval can be tried again', async () => {
    await ssh.wait('the failed approval', (s) => s.approval === 'failed')
    await ssh.shot('7-approval-failed')
    ssh.control('fail-approve')
    await ssh.click('setup-approve')
    await ssh.paired()
    await ssh.shot('8-home')
    const call = ssh.lines('calls.jsonl').at(-1) as string[]
    must(call[0] === '--approve-code' && call[1], 'no approval call')
    same(call.slice(2), FLAGS, 'the approval\'s flags')
    return 'paired with no admin action, 1 live key'
  })
  await check('"Run setup again" opens the wizard; Cancel leaves the pairing as it was', async () => {
    await ssh.app.run(`history.pushState({}, '', '/learner/app/settings'); dispatchEvent(new PopStateEvent('popstate'))`)
    await ssh.wait('the settings page', () => ssh.click('setup-again').then(() => true, () => false))
    await ssh.at('server')
    await ssh.click('setup-cancel')
    await ssh.paired()
  })
  await ssh.app.close()

  const existing = launch('wizard-existing')
  await check('"It already runs": a URL with no server is told; the right one pairs once an admin approves; nothing is installed', async () => {
    await existing.app.open()
    await existing.at('server')
    await existing.click('setup-server-existing')
    await existing.click('setup-next')
    await existing.at('details')
    await existing.type('setup-existing-url', 'http://127.0.0.1:9')
    await existing.click('setup-next')
    await existing.at('machine')
    await existing.click('Live feedback in Claude Code')
    await existing.click('setup-next')
    const s = await existing.wait('the unreachable server', (s) => s.work === 'blocked')
    must(s.problem.includes('No Learner server answers at http://127.0.0.1:9'), s.problem)
    await existing.shot('1-unreachable')
    await existing.click('setup-back')
    await existing.at('machine')
    await existing.click('setup-back')
    await existing.at('details')
    await existing.type('setup-existing-url', `${base}/`)
    await existing.click('setup-next')
    await existing.at('machine')
    await existing.click('setup-next')
    await existing.wait('the server found', (s) => s.work === 'ready' && s.next === 'Connect')
    await existing.click('setup-next')
    const v = await existing.app.until('a user code', 60_000, (v) => v.pair === 'waiting' && v.userCode)
    await existing.shot('2-pair')
    must((await decide(admin, v.userCode)).status === 200, 'approval refused')
    await existing.paired()
    const home = await existing.app.until('the hook off', 30_000, (v) => /your choice/.test(v.hook))
    must(!existsSync(join(existing.app.home, '.claude/learning-hook.json')), 'the hook was installed against the choice')
    must(existing.lines('calls.jsonl').every((c) => c[1] === '--dry-run'), 'setup did something for a server that already runs')
    return `"${s.problem.slice(0, 60)}…"; paired; ${home.hook}`
  })
  await existing.app.close()

  const local = launch('wizard-local')
  await check('"On this computer" (Linux): installs, approves its own code and pairs', async () => {
    local.control('left-out-growthbook', '')
    await local.app.open()
    await local.at('server')
    await local.click('setup-server-local')
    await local.click('setup-next')
    await local.at('details')
    await local.type('setup-admin-email', 'admin@example.org')
    await local.click('setup-next')
    await local.at('machine')
    await local.click('setup-next')
    await local.wait('the plan', (s) => s.screen === 'review' && s.work === 'ready')
    must(await local.app.run(`${FIND} return $('setup-left-out')?.textContent.includes('set up without GrowthBook')`), 'the review does not say what the server was set up without')
    await local.shot('4-review')
    await local.click('setup-next')
    await local.paired()
    same(local.lines('calls.jsonl').find((c) => c[1] === '--yes'), ['--json', '--yes', '--server', 'local', '--admin-email', 'admin@example.org', '--schedules', 'off', '--hook', 'none', '--uploader', 'no', '--without-growthbook', '--with-embeddings'], 'the install\'s flags')
    return 'paired, 1 live key'
  })
  await local.app.close()
}
