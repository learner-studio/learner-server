import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import agent from './deploy/app.learner.uploader.plist' with { type: 'text' }
import unit from './deploy/learner-uploader.service' with { type: 'text' }
import { defaultClientId, KEY_FILE, pair, paired } from './pair.js'

/**
 * Set up learner-upload for this user: pair with the server if this machine has no key it takes, write
 * ~/.learner/uploader.json, and run the uploader under systemd --user (Linux) or launchd (macOS).
 *
 *   install.ts --server-url URL [--client-id ID]
 *   install.ts --check                 exit 1 unless it is configured, its key is taken and its service runs
 *
 * Running it again changes nothing that is already right. Settings it does not own are kept.
 */
const CONFIG = join(homedir(), '.learner/uploader.json')
const mac = process.platform === 'darwin'
const SERVICE = mac ? join(homedir(), 'Library/LaunchAgents/app.learner.uploader.plist') : join(homedir(), '.config/systemd/user/learner-uploader.service')

const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
export const uploaderConfig = (): Record<string, unknown> & { serverUrl?: string; clientId?: string; keyFile?: string } => JSON.parse(text(CONFIG) || '{}')
/** What runs the uploader: bun and this checkout's, or `learner-setup` itself where it is compiled in (scripts/setup.ts). */
const PROGRAM = import.meta.dir.startsWith('/$bunfs') ? [process.execPath, 'uploader'] : [Bun.which('bun') ?? process.execPath, join(import.meta.dir, 'index.ts')]
/** The shipped unit or agent, with `program` as what it runs. */
export const serviceFile = (template: string, program: string[]) => template.replace(/^(<!--[^]*?-->|#.*\n)/gm, '')
  .replace('<string>PROGRAM</string>', () => program.map((part) => `<string>${part.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`).join('\n    '))
  .replace('PROGRAM', () => program.map((part) => (/^[\w@+=:,./-]+$/.test(part) ? part : `"${part.replace(/["\\]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`)).join(' '))
const wantedService = () => serviceFile(mac ? agent : unit, PROGRAM)
// A login over SSH may leave XDG_RUNTIME_DIR out, and `systemctl --user` needs it to find the user's manager.
const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}` }
const run = (cmd: string, ...args: string[]) => { execFileSync(cmd, args, { env, stdio: ['ignore', 'ignore', 'pipe'] }) }
const succeeds = (cmd: string, ...args: string[]) => { try { run(cmd, ...args); return true } catch { return false } }
const running = () => (mac ? succeeds('launchctl', 'print', `gui/${userInfo().uid}/app.learner.uploader`) : succeeds('systemctl', '--user', 'is-active', '--quiet', 'learner-uploader'))
const write = (path: string, content: string, mode: number) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, content, { mode }) }

async function check() {
  const { serverUrl, clientId, keyFile } = uploaderConfig()
  const key = !serverUrl || !clientId ? 'not configured' : await paired(serverUrl, clientId, keyFile).then((ok) => (ok ? 'ok' : 'refused'), () => 'server unreachable')
  const service = running() && text(SERVICE) === wantedService() ? 'running' : existsSync(SERVICE) ? 'not running as installed' : 'not installed'
  return { ok: key === 'ok' && service === 'running', serverUrl, clientId, key, service }
}

async function install(options: { serverUrl: string; clientId: string }) {
  if (!mac && !succeeds('systemctl', '--user', 'show-environment')) throw new Error('systemd has no session for this user: log in as them (not through su or sudo), then run this again')
  const next = JSON.stringify({ ...uploaderConfig(), ...options, keyFile: KEY_FILE }, null, 2) + '\n'
  const changed = text(CONFIG) !== next
  if (changed) write(CONFIG, next, 0o600)
  const service = wantedService()
  if (changed || text(SERVICE) !== service || !running()) {
    write(SERVICE, service, 0o644)
    if (mac) {
      succeeds('launchctl', 'bootout', `gui/${userInfo().uid}/app.learner.uploader`)
      run('launchctl', 'bootstrap', `gui/${userInfo().uid}`, SERVICE)
    } else {
      run('systemctl', '--user', 'daemon-reload')
      run('systemctl', '--user', 'enable', 'learner-uploader')
      run('systemctl', '--user', 'restart', 'learner-uploader')
      // Without lingering, the service stops when this user logs out.
      if (!existsSync(`/var/lib/systemd/linger/${userInfo().username}`) && !succeeds('loginctl', 'enable-linger')) console.error('the uploader stops when you log out: `sudo loginctl enable-linger $USER` keeps it running')
    }
  }
}

export async function main() {
  const { values } = parseArgs({ options: { 'server-url': { type: 'string' }, 'client-id': { type: 'string' }, check: { type: 'boolean' } } })
  if (!values.check) {
    const serverUrl = (values['server-url'] ?? uploaderConfig().serverUrl)?.replace(/\/+$/, '')
    if (!serverUrl) throw new Error('--server-url is required')
    const clientId = values['client-id'] ?? uploaderConfig().clientId ?? defaultClientId()
    if (!(await paired(serverUrl, clientId))) await pair({ serverUrl, clientId, onCode: ({ userCode, url }) => console.log(`approve code ${userCode} for device ${clientId}${url ? ` at ${url}` : ''}`) })
    await install({ serverUrl, clientId })
  }
  const status = await check()
  console.log(JSON.stringify(status))
  process.exitCode = status.ok ? 0 : 1
}

if (import.meta.main) await main()
