/**
 * The guided Learner setup, started by ./install.sh. It asks what this machine should have, shows the plan, and calls
 * the scripts that do the work; what each of them does is theirs:
 *   the server    scripts/release.ts builds it, `<release>/install server` (scripts/server-install.ts, on a Mac server-install-macos.ts) installs it, here or over SSH
 *   the hook      clients/hook/src/install.ts
 *   the uploader  clients/uploader/src/install.ts, and pair.ts for this machine's key
 * Only Node's and Bun's own modules are imported statically: on a fresh clone nothing else is installed yet.
 *
 * Compiled (`bun run build:setup`) it is `learner-setup`, which needs no checkout: it downloads the server's release
 * (scripts/fetch-release.ts), and is itself the hook and the uploader that it installs:
 *   learner-setup hook | hook-install | uploader | uploader-install ...     as clients/{hook,uploader}/src/{index,install}.ts
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { DOCKER_ELSEWHERE, dockerDetail, dockerPackages, installDocker } from './components/docker.js'
import { ETC, LEFT_OUT, SETTINGS, envFile, portFree, text, words } from './components/host.js'
import { leftOut, linuxComponents, macComponents, partId, partIds, partOptions } from './components/index.js'
import { MAC_FEATURES, macToolSteps, macToolsHere } from './mac-tools.js'
import { buildRelease, releaseDir, sourceVersion, versionIn, type Target } from './release.js'
import { asLines, describe, read, run, runSteps, sendOutputTo, sh, type Mode, type State, type Step } from './steps.js'

const HELP = `./install.sh                 asks; every answer also has a flag:

  --server ssh|local|existing|skip
      ssh        on a Linux machine elsewhere (systemd, Postgres 17 with pgvector; uses sudo): --ssh-host HOST (your own ssh config and keys)
      local      on this machine: such a Linux machine, or a Mac with Apple silicon (Postgres 17 from Homebrew if it has none)
      existing   a server that already runs: --server-url URL
  --admin-email EMAIL          local, ssh: who owns the server
  --public-url URL             local, ssh: the API's URL for other machines, e.g. https://learner.example.org/learner-api
                               (without it only the server's own machine can reach it)
  --web-url URL                local, ssh: the web app's URL behind your login gate, <origin>/learner
  --port N  --run-as USER  --database-url-file FILE  --schedules on|off  --gate-key  --without-growthbook  --without-embeddings
                               local, ssh: see scripts/install.ts. FILE is on the server's machine.
                               --run-as and --gate-key are for Linux. A part left out stays so on later runs, until
                               --with-growthbook or --with-embeddings
  --release-dir DIR            local, ssh: install this release (scripts/release.ts made it) instead of building one
  --hook claude,agy|none       live feedback in Claude Code / Antigravity CLI on this machine
  --uploader yes|no            send this machine's Claude and Codex sessions to a server elsewhere
  --client-id ID               this machine's name on a server elsewhere (default: its host name)
  --mac-features imports,chats|none
                               on a Mac, what the app needs for your ChatGPT and Claude chats. imports: ai-vault, which reads the
                               data export you request from each (no browser, no sign-in). chats: also its browser, to fetch new
                               chats every hour signed in as you, which both providers' consumer terms forbid

  --yes        no questions and no confirmation
  --dry-run    show what would be done, change nothing
  --check      report what is set up here (with flags: whether exactly that is); exit 1 if something is not right
  --approve-code CODE
               with --server local or ssh: let the client that shows this code pair with the server installed there
  --json       for the Learner app: no questions, and JSON only. With --dry-run, the plan as one object; with --yes or
               --approve-code, one event per line, the last of them the result`

const APP = 'The Learner app (macOS and Linux) is a download: https://github.com/learner-studio/learner-server/releases'

const COMPILED = import.meta.dir.startsWith('/$bunfs')
const ROOT = join(import.meta.dir, '..')
type PlanStep = Step & { id: string }
const fail = (message: string): never => { throw new Error(message) }
/** A line for the person; with --json it becomes a log event or a note of the plan. */
let say = (line: string): void => console.log(line)
const shellQuote = (arg: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)

export const OPTIONS = {
  server: { type: 'string' }, 'ssh-host': { type: 'string' }, 'server-url': { type: 'string' }, 'admin-email': { type: 'string' }, 'public-url': { type: 'string' },
  'web-url': { type: 'string' }, port: { type: 'string' }, 'run-as': { type: 'string' }, 'database-url-file': { type: 'string' }, schedules: { type: 'string' },
  'gate-key': { type: 'boolean' }, ...partOptions, 'release-dir': { type: 'string' }, hook: { type: 'string' }, uploader: { type: 'string' }, 'client-id': { type: 'string' },
  'mac-features': { type: 'string' },
  yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, check: { type: 'boolean' }, json: { type: 'boolean' }, 'approve-code': { type: 'string' }, help: { type: 'boolean' },
} as const
type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'] & Partial<Record<`with-${string}` | `without-${string}`, boolean>>

/** The optional parts this setup can put on that server. */
const offered = (f: Flags, platform: NodeJS.Platform = process.platform) => (f.server === 'local' && platform === 'darwin' ? macComponents : f.server === 'ssh' || f.server === 'local' ? linuxComponents : [])
/** Background grading (`--schedules on`) and the parts it does not work without, by id: it finds its evidence by meaning. */
const GRADING = { requires: ['embeddings'] }
const canGrade = (f: Flags, platform?: NodeJS.Platform) => GRADING.requires.every((id) => offered(f, platform).some((c) => partId(c) === id) && !leftOut(f).includes(id))

/** Why these answers cannot work together, or undefined. */
export function conflict(f: Flags, platform: NodeJS.Platform = process.platform): string | undefined {
  const oneOf = (name: 'server' | 'uploader' | 'schedules', values: string[]) => (f[name] !== undefined && !values.includes(f[name]) ? `--${name} is one of ${values.join(', ')}` : undefined)
  const hooks = hookList(f.hook), elsewhere = f.server === 'ssh' || f.server === 'existing', client = hooks.length > 0 || f.uploader === 'yes'
  for (const name of ['server-url', 'public-url'] as const) if (f[name] !== undefined) {
    const url = URL.parse(f[name])
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.search || url.hash) return `--${name} is an http(s) URL without credentials, query or fragment`
  }
  return oneOf('server', ['local', 'ssh', 'existing', 'skip']) ?? oneOf('uploader', ['yes', 'no']) ?? oneOf('schedules', ['on', 'off'])
    ?? (hooks.some((h) => h !== 'claude' && h !== 'agy') ? '--hook takes claude, agy or none (Codex: its hook has no installer yet)' : undefined)
    ?? (macFeatures(f).some((name) => !MAC_FEATURES.includes(name)) ? `--mac-features takes ${MAC_FEATURES.join(', ')} or none` : undefined)
    ?? (macFeatures(f).length && platform !== 'darwin' ? '--mac-features is for a Mac' : undefined)
    ?? (f.server === 'local' && platform === 'darwin' && (f['run-as'] || f['gate-key']) ? '--run-as and --gate-key are for a server on Linux: on a Mac it runs as you, without nginx' : undefined)
    ?? (f.schedules === 'on' && (f.server === 'local' || f.server === 'ssh') && !canGrade(f, platform) ? `background grading needs the embedding model, which finds its evidence: keep it (--with-embeddings, not --without-embeddings), or turn grading off (--schedules off)` : undefined)
    ?? (f.server === 'ssh' && !f['ssh-host'] ? '--server ssh needs --ssh-host' : undefined)
    ?? (f['approve-code'] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9-]{3,31}$/.test(f['approve-code']) ? '--approve-code takes the code that the client shows' : undefined)
    ?? (f['approve-code'] && f.server !== 'local' && f.server !== 'ssh' ? '--approve-code is for a server that this setup installed (--server local or ssh): elsewhere the server\'s admin approves the code in its web app' : undefined)
    ?? (f['ssh-host'] !== undefined && f.server !== 'ssh' ? '--ssh-host goes with --server ssh' : undefined)
    ?? (f['ssh-host']?.startsWith('-') ? '--ssh-host is a host name' : undefined)
    ?? (f.server === 'existing' && !f['server-url'] ? '--server existing needs --server-url' : undefined)
    ?? ((f.server === 'local' || f.server === 'ssh') && !f['admin-email'] && !f.check && !f['approve-code'] ? `--server ${f.server} needs --admin-email` : undefined)
    ?? (f.server === 'ssh' && client && !f['public-url'] && !f['server-url'] ? 'this machine can reach a server elsewhere only through a URL: pass --public-url (or --server-url, if you reach it another way, such as your own tunnel)' : undefined)
    ?? (f.uploader === 'yes' && !elsewhere ? 'the uploader is for a server on another machine: a server here reads this machine\'s sessions itself' : undefined)
    ?? (client && f.server === 'skip' && !f['server-url'] ? 'the hook needs a server: --server existing --server-url URL' : undefined)
}
const hookList = (hook: string | undefined) => (!hook || hook === 'none' ? [] : hook.split(',').map((h) => h.trim()))
const macFeatures = (f: Flags) => hookList(f['mac-features'])

// ---------------------------------------------------------------- questions
function choose(question: string, choices: [value: string, label: string][]): string {
  console.log(`\n${question}`)
  choices.forEach(([, label], i) => console.log(`  ${i + 1}. ${label}`))
  for (;;) {
    const at = Number(prompt(`Choose 1-${choices.length} [1]:`) || '1')
    if (choices[at - 1]) return choices[at - 1]![0]
  }
}
const askText = (question: string, initial?: string): string => { for (;;) { const v = (initial ? prompt(question, initial) : prompt(question)) ?? fail('no answer'); if (v.trim()) return v.trim() } }

function questions(f: Flags): Flags {
  f.server ??= choose('Where should the Learner server run?', [
    ['ssh', 'On a Linux machine elsewhere: install it there over SSH'],
    ['local', 'On this machine'], ['existing', 'It already runs somewhere: connect this machine to it'], ['skip', 'No server'],
  ])
  if (f.server === 'ssh') f['ssh-host'] ??= askText('SSH host (as you would type it after `ssh`):')
  if (f.server === 'existing') f['server-url'] ??= askText('The server\'s API URL (e.g. https://learner.example.org/learner-api):')
  if (f.server === 'local' || f.server === 'ssh') {
    f['admin-email'] ??= askText('Your email (the server\'s owner and admin):')
    f['public-url'] ??= prompt('API URL for other machines, behind your own nginx and TLS (empty: only the server\'s machine):')?.trim() || undefined
    if (canGrade(f)) f.schedules ??= choose('Grade past sessions in the background? It spends the Codex or Claude quota of the server\'s user.', [['off', 'No, only live feedback'], ['on', 'Yes']])
  }
  const reachable = f.server === 'local' || f.server === 'existing' || Boolean(f['public-url'] || f['server-url'])
  if (f.server !== 'skip' && !reachable) console.log('\nThis machine cannot reach that server without a URL, so its hook and uploader are skipped.')
  if (f.server !== 'skip' && reachable) {
    f.hook ??= choose('Live feedback in which CLI on this machine?', [['claude', 'Claude Code'], ['agy', 'Antigravity CLI'], ['claude,agy', 'Both'], ['none', 'None']])
    if (f.server !== 'local') f.uploader ??= choose('Send this machine\'s Claude and Codex sessions to the server?', [['yes', 'Yes'], ['no', 'No']])
  }
  if (MAC && f['mac-features'] === undefined) {
    const imports = choose('Import the data exports you request from ChatGPT and Claude on this Mac? It installs ai-vault: no browser, no sign-in.', [['', 'No'], ['imports', 'Yes']])
    const chats = choose('Also fetch new chats every hour with your browser sign-in? ai-vault then signs in to ChatGPT and Claude as you, with cookies copied from your browser and kept in ~/.ai-vault. '
      + "Automated access is against both providers' consumer terms: your accounts are at your own risk.", [['', 'No'], ['chats', 'Yes']])
    f['mac-features'] = [imports, chats].filter(Boolean).join(',') || 'none'
  }
  return f
}

// ---------------------------------------------------------------- the machine the server goes on
interface Machine {
  name: string
  /** The argv that runs `cmd` there. */
  on: (cmd: string[], tty?: boolean) => string[]
  facts: Record<string, string>
  /** The prefix that makes a command there root's; empty on a Mac, where the server is its user's own. */
  root: string[]
  /** Where the installed releases are, by version, and the link to the one that runs. */
  releases: string
  current: string
}
const MAC = process.platform === 'darwin'
const LINUX_PLACES = { releases: '/opt/learner', current: '/opt/learner/current' }
/** The same on this machine. */
const PLACES = MAC ? { releases: join(ETC, 'releases'), current: join(ETC, 'current') } : LINUX_PLACES
/** This Mac. The login session and the Postgres on port 5432 are checked by the installer itself. */
function thisMac(): Machine {
  if (process.arch !== 'arm64') fail('this Mac cannot have the server: it is built for Apple silicon')
  if (userInfo().uid === 0) fail('run it as yourself, without sudo: on a Mac the server belongs to one user')
  const installed = existsSync(PLACES.releases) ? readdirSync(PLACES.releases).filter((name) => versionIn(join(PLACES.releases, name))) : []
  return { name: 'this Mac', on: (cmd) => cmd, facts: { arch: process.arch, installed: installed.join(' '), leftout: text(LEFT_OUT), parts: macComponents.filter((c) => existsSync(c.trace)).map(partId).join(' ') }, root: [], ...PLACES }
}
const PROBE = `echo "os=$(uname -s)"; echo "arch=$(uname -m)"; echo "uid=$(id -u)"; echo "home=$HOME"
[ -d /run/systemd/system ] && echo systemd=1; sudo -n true 2>/dev/null && echo sudo=free; command -v sudo >/dev/null && echo hassudo=1
has() { for d in "$1"/*; do [ -f "$d/VERSION" ] && printf '%s ' "$(basename "$d")"; done; }
echo "installed=$(has /opt/learner)"; echo "staged=$(has "$HOME/.cache/learner")"; [ -e /opt/learner/current ] && echo current=1
[ -S /run/postgresql/.s.PGSQL.5432 ] && echo postgres=1
echo "parts=$(${linuxComponents.map((c) => `[ -e ${c.trace} ] && printf '${partId(c)} '`).join('; ')})"
echo "leftout=$(cat /etc/learner/left-out 2>/dev/null | tr '\\n' ' ')"; command -v docker >/dev/null && echo docker=1; (. /etc/os-release && echo "distro=$ID" && echo "release=$VERSION_ID")
[ -f /etc/systemd/system/learner-api.service ] && case "$(head -n 1 /etc/systemd/system/learner-api.service)" in "# Written by the Learner installer"*) ;; *) echo foreign=1;; esac; true`

/** Look at the machine (reads only). `host` undefined: this one. Host keys are checked as your ssh config says. */
function machine(host: string | undefined, interactive: boolean): Machine {
  if (host === undefined && MAC) return thisMac()
  const on = (cmd: string[], tty = false) => (host === undefined ? cmd : ['ssh', ...(interactive ? [] : ['-o', 'BatchMode=yes']), ...(tty && interactive ? ['-t'] : []), '--', host, cmd.map(shellQuote).join(' ')])
  const name = host ?? 'this machine'
  const probe = read(on(['sh', '-s']), { input: PROBE })
  if (probe.code !== 0) fail(`cannot run a command on ${name}: ${probe.err || `exit ${probe.code}`}${host !== undefined && !interactive ? `\nNobody can answer ssh's questions here: \`ssh ${host}\` must work in a terminal without a password or a question first` : ''}`)
  const facts = Object.fromEntries(probe.out.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
  if (facts.os !== 'Linux' || !facts.systemd) fail(`${name} cannot have the server: it needs Linux with systemd (found ${facts.os}${facts.systemd ? '' : ', no systemd'})`)
  if (!['x86_64', 'aarch64'].includes(facts.arch ?? '')) fail(`${name} is ${facts.arch}: the server is built for x86_64 and aarch64`)
  if (facts.uid !== '0' && !facts.hassudo) fail(`${name}: you are not root there and it has no sudo`)
  if (facts.uid !== '0' && !facts.sudo && !interactive) fail(`${name}: sudo asks for a password there, and nobody can type it here: run ./install.sh in a terminal without --yes, or sign in there as a user whose sudo asks for none`)
  return { name, on, facts, root: facts.uid === '0' ? [] : facts.sudo ? ['sudo', '-n'] : ['sudo'], ...LINUX_PLACES }
}

/** Let the client that shows `code` pair, with the admin's key on the server's own machine. Again is fine. */
async function approveCode(m: Machine, code: string) {
  const { code: exit, err } = await run(m.on([...m.root, `${m.current}/install`, 'approve', code, '--yes'], true))
  if (exit !== 0 && !err.includes('already approved')) throw new Error(`${m.name} did not approve the code${err ? `: ${err.trim()}` : ' (see above)'}`)
}

const SERVER_FLAGS = ['admin-email', 'public-url', 'web-url', 'port', 'run-as', 'database-url-file', 'schedules'] as const

/** Where the server's release comes from. `dir` is empty until a download is here. */
interface Source { version: string; dir: string; get?: Pick<PlanStep, 'title' | 'detail'> & { run: () => Promise<unknown> } }
async function source(f: Flags, target: Target): Promise<Source> {
  const given = f['release-dir']
  if (given) {
    const version = versionIn(given) ?? fail(`${given} is not a complete release (it has no VERSION)`)
    return { version, dir: given }
  }
  if (COMPILED) {
    const { fetchRelease, RELEASE_VERSION } = await import('./fetch-release.js')
    const from: Source = { version: RELEASE_VERSION, dir: '', get: { title: 'download the server', detail: `release ${RELEASE_VERSION} for ${target.slice(4)}, about 130 MB, checked against its published checksum`, run: async () => { from.dir = await fetchRelease(target) } } }
    return from
  }
  const version = sourceVersion(), dir = releaseDir(target)
  return { version, dir, get: { title: 'build the server', detail: `release ${version} for ${target.slice(4)}`, run: () => buildRelease(target) } }
}

async function serverSteps(f: Flags, m: Machine): Promise<PlanStep[]> {
  // Told before the build; `install server` checks the rest (versions, roles) as root.
  if (m.facts.foreign) fail(`${m.name} already runs Learner another way (its learner-api unit is not this installer's): a checkout is updated with \`bun run deploy\``)
  const mac = f.server === 'local' && MAC
  if (mac) {
    const brew = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].some((path) => existsSync(path))
    if (!brew && !f['database-url-file'] && !existsSync(join(ETC, 'db.env')) && await portFree(5432)) fail('Learner needs Postgres 17, and this Mac has neither that nor Homebrew to install it with. Install Homebrew (https://brew.sh; it asks for your password) or Postgres.app with Postgres 17, then try again')
  } else if (!m.facts.postgres && !m.facts.current && !f['database-url-file']) fail(`${m.name} has no running Postgres 17: install it (Debian 13: sudo apt install postgresql postgresql-17-pgvector), or name a database with --database-url-file`)
  const docker = mac || m.facts.docker || leftOut(f).includes('growthbook') ? undefined : dockerPackages(m.facts.distro, m.facts.release) ?? fail(`${m.name} has no Docker, which GrowthBook runs in: ${DOCKER_ELSEWHERE}`)
  const from = await source(f, mac ? 'bun-darwin-arm64' : m.facts.arch === 'aarch64' ? 'bun-linux-arm64' : 'bun-linux-x64')
  const has = (where: 'installed' | 'staged') => (m.facts[where] ?? '').split(' ').includes(from.version)
  const there = () => (f.server === 'local' ? from.dir : `${m.facts.home}/.cache/learner/${from.version}`)
  const args = [...SERVER_FLAGS.flatMap((name) => (f[name] ? [`--${name}`, f[name]] : [])), ...(f['gate-key'] ? ['--gate-key'] : []), ...leftOut(f).map((id) => `--without-${id}`), ...partIds.map((id) => `with-${id}` as const).filter((name) => f[name]).map((name) => `--${name}`)]
  const installed = () => `${m.releases}/${from.version}/install`
  const steps: PlanStep[] = []
  if (from.get) steps.push({
    id: 'release', title: from.get.title, detail: from.get.detail,
    ok: () => has('installed') || versionIn(from.dir) === from.version,
    run: async () => { await from.get!.run() },
  })
  if (f.server === 'ssh') steps.push({
    id: 'copy', title: `copy it to ${m.name}`, detail: `into ~/.cache/learner there, about 130 MB, removed after the install`,
    ok: () => has('installed') || has('staged'),
    run: async () => {
      const [to, tmp] = [shellQuote(there()), shellQuote(`${there()}.tmp`)]
      const script = `set -e; umask 077; rm -rf ${tmp}; mkdir -p ${tmp}; tar -xzf - --no-same-owner -C ${tmp}; rm -rf ${to}; mv ${tmp} ${to}`
      // A Mac's tar would add its own files and attributes to the archive.
      const tar = Bun.spawn(['tar', ...(process.platform === 'darwin' ? ['--no-xattrs'] : []), '-czf', '-', '-C', from.dir, '.'], { stdout: 'pipe', stderr: 'ignore', env: { ...process.env, COPYFILE_DISABLE: '1' } })
      const ssh = await run(m.on(['sh', '-c', script]), { input: tar.stdout })
      if (ssh.code !== 0 || await tar.exited !== 0) throw new Error(`the copy to ${m.name} failed${ssh.err ? `: ${ssh.err.trim()}` : ''}`)
      m.facts.staged += ` ${from.version}`
    },
  })
  if (docker) steps.push({
    id: 'docker', title: `install Docker on ${m.name}`, detail: dockerDetail(docker),
    ok: () => Boolean(m.facts.docker),
    run: async () => { await sh(m.on([...m.root, ...installDocker(docker)], true)); m.facts.docker = '1' },
  })
  const chosen = offered(f).filter((c) => !leftOut(f).includes(partId(c))).map((c) => `; ${c.name} (${c.cost})`).join('')
  steps.push({
    id: 'server', title: `install the server on ${m.name}`, detail: mac
      ? `as you, without sudo: Postgres 17 with Homebrew (about 80 MB) unless this Mac runs it already, database \`learner\` with vector search (pgvector, compiled here if that Postgres has none), settings, keys and the release in ${ETC}, and launchd agents (app.learner.server.*) that start at each login${chosen}`
      : `as root: database \`learner\`, /etc/learner, /opt/learner, units learner-api and learner-worker, the admin's key${chosen}`,
    ok: () => {
      if (!has('installed')) return false
      const cmd = m.on([...m.root, installed(), 'server', ...args, '--check'], true)
      if (m.root.length !== 1) return read(cmd).code === 0
      return Bun.spawnSync(cmd, { stdio: ['inherit', 'inherit', 'inherit'] }).exitCode === 0 // sudo asks for its password
    },
    run: async () => {
      const held = () => {} // Ctrl-C is for the install, which puts the old version back: wait for that
      process.on('SIGINT', held)
      const { code, err } = await run(m.on([...m.root, has('installed') ? installed() : `${there()}/install`, 'server', ...args], true))
      process.off('SIGINT', held)
      if (code > 1 && f.server === 'ssh') throw new Error(`the connection to ${m.name} was lost. The install there finishes, or puts the old version back, by itself: wait a few minutes, then run this again`)
      if (code !== 0) throw new Error(`the server install on ${m.name} stopped${err ? `: ${err.slice(Math.max(0, err.lastIndexOf('install: '))).trim()}` : ' (see above)'}`)
      m.facts.installed += ` ${from.version}`
      if (f.server === 'ssh') await sh(m.on(['sh', '-c', `rm -rf ${shellQuote(there())} ${shellQuote(`${there()}.tmp`)}; rmdir ${shellQuote(dirname(there()))} 2>/dev/null || true`]))
    },
  })
  return steps
}

// ---------------------------------------------------------------- this machine
/** `bun install`, remembered by its lockfile: a rerun with nothing new does nothing. */
const dependencies: PlanStep = {
  id: 'dependencies', title: 'install this checkout\'s dependencies', detail: 'bun install: Pikku and the rest, at the locked versions',
  ok: () => { const stamp = join(ROOT, 'node_modules/.learner-setup'); return existsSync(stamp) && readFileSync(stamp, 'utf8') === lockHash() && existsSync(join(ROOT, 'packages/functions/.pikku')) },
  run: async () => {
    await sh(['bun', 'install', '--frozen-lockfile'], { cwd: ROOT })
    if (!existsSync(join(ROOT, 'packages/functions/.pikku'))) await sh(['bun', 'run', '--cwd', 'packages/functions', 'generate'], { cwd: ROOT }) // an unchanged lockfile skips `prepare`
    writeFileSync(join(ROOT, 'node_modules/.learner-setup'), lockHash())
  },
}
const lockHash = () => createHash('sha256').update(readFileSync(join(ROOT, 'bun.lock'))).update(Bun.version).digest('hex')

const HOOK_CONFIG = join(homedir(), '.claude/learning-hook.json'), UPLOADER_CONFIG = join(homedir(), '.learner/uploader.json')
const readJson = (path: string): Record<string, unknown> => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return {} } }
/** The port of the server installed here; on Linux from its unit, because learner.env is root's. */
const localPort = () => { if (MAC) return envFile(SETTINGS).LEARNER_PORT; try { return readFileSync('/etc/systemd/system/learner-api.service', 'utf8').match(/^Environment=PORT=(\d+)$/m)?.[1] } catch { return undefined } }

/** Compiled, the hook and the uploader run from here: the app they came with may move, or be an image that is not mounted. */
const PROGRAM = join(homedir(), '.learner/bin/learner-setup')
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const program: PlanStep = {
  id: 'program', title: 'put the program of the hook and the uploader in place', detail: PROGRAM,
  ok: () => process.execPath === PROGRAM || (existsSync(PROGRAM) && digest(PROGRAM) === digest(process.execPath)),
  run: () => {
    mkdirSync(dirname(PROGRAM), { recursive: true, mode: 0o700 })
    writeFileSync(`${PROGRAM}.tmp`, readFileSync(process.execPath)) // its content only: a Mac's quarantine mark stays behind
    chmodSync(`${PROGRAM}.tmp`, 0o755)
    renameSync(`${PROGRAM}.tmp`, PROGRAM)
    // An uploader that runs keeps the old program until it starts again; where there is none, this does nothing.
    if (process.platform === 'darwin') read(['launchctl', 'kickstart', '-k', `gui/${userInfo().uid}/app.learner.uploader`])
    else read(['systemctl', '--user', 'try-restart', 'learner-uploader'])
  },
}
const CLIENTS = {
  hook: async () => (await import('../clients/hook/src/index.js')).main(),
  'hook-install': async () => (await import('../clients/hook/src/install.js')).main(),
  uploader: async () => { await import('../clients/uploader/src/index.js') },
  'uploader-install': async () => (await import('../clients/uploader/src/install.js')).main(),
}
/** `learner-setup hook ...` and the others. An install wires the program at its lasting place, whoever asks for it. */
async function client(name: keyof typeof CLIENTS, args: string[]) {
  if (name.endsWith('-install') && process.execPath !== PROGRAM && !args.includes('--check') && !args.includes('--uninstall')) {
    if (!(await program.ok())) await program.run()
    process.exitCode = (await run([PROGRAM, name, ...args])).code
  } else {
    process.argv.splice(2, 1) // the client reads its own arguments, and this name is not one
    await CLIENTS[name]()
  }
}
/** Run a client's own installer; its answer is one JSON line. */
const installer = (name: 'hook' | 'uploader', ...args: string[]) => read(COMPILED ? [existsSync(PROGRAM) ? PROGRAM : process.execPath, `${name}-install`, ...args] : [process.execPath, join(ROOT, 'clients', name, 'src/install.ts'), ...args])
const hookInstall = (provider: string, ...args: string[]) => installer('hook', ...(provider === 'agy' ? ['--provider', 'agy'] : []), ...args)
/** What `uploader-install` reports, also when it exits 1. */
const uploaderStatus = (r: ReturnType<typeof read>): { ok: boolean; serverUrl?: string; clientId?: string; key: string; service: string } => { try { return JSON.parse(r.out.split('\n').at(-1)!) } catch { throw new Error(r.err || r.out) } }

/** Where this machine's clients reach the server; undefined when they cannot. */
const serverUrl = (f: Flags) => (f.server === 'local' ? `http://127.0.0.1:${f.port ?? localPort() ?? 3010}` : f.server === 'skip' ? undefined : (f['server-url'] ?? f['public-url'])?.replace(/\/+$/, ''))

function clientSteps(f: Flags, m: Machine | undefined, interactive: boolean): PlanStep[] {
  const steps: PlanStep[] = [], hooks = hookList(f.hook), uploads = f.uploader === 'yes'
  const elsewhere = f.server !== 'local'
  const url = () => serverUrl(f)!
  if ((hooks.length || uploads) && elsewhere) {
    const server = () => fetch(`${url()}/api/health`, { signal: AbortSignal.timeout(5000), redirect: 'error' }).then(async (r) => (await r.json() as { product?: string }).product === 'learner-server')
    steps.push({
      id: 'reach', title: `a Learner server answers at ${url()}`,
      ok: server,
      run: async () => {
        const what = `no Learner server answers at ${url()}/api/health${f.server === 'ssh' ? ': set up nginx there as shown above' : ': check the URL, and that the server runs'}`
        if (!interactive) throw new Error(`${what}. Then run this again`)
        say(`           ${what}. Waiting 10 minutes; Ctrl-C is fine, a rerun goes on from here.`)
        for (const deadline = Date.now() + 600_000; !(await server().catch(() => false)); await Bun.sleep(3000)) if (Date.now() > deadline) throw new Error(what)
      },
    })
    // Loaded when it runs: before `bun install` its imports are not there. The key is then in pair.ts's KEY_FILE.
    const pairing = () => import('../clients/uploader/src/pair.js')
    const clientId = async () => f['client-id'] ?? (readJson(UPLOADER_CONFIG).clientId as string | undefined) ?? (await pairing()).defaultClientId()
    steps.push({
      id: 'pair', title: 'pair this machine with it', detail: `${f.server === 'ssh' ? `approved over SSH on ${m!.name}` : 'with a code that the server\'s admin approves'}; its key goes to ~/.learner/device-key.env`,
      ok: async () => (await pairing()).paired(url(), await clientId()),
      run: async () => {
        const id = await clientId()
        await (await pairing()).pair({ serverUrl: url(), clientId: id, onCode: async ({ userCode, url: page }) => {
          if (m) return approveCode(m, userCode)
          say(`\n  Code: ${userCode}   (device "${id}")\n  The server's admin approves it ${page && /\/learner\/device/.test(page) ? `at ${page}\n  or ` : ''}on the server with: sudo /opt/learner/current/install approve ${userCode}\n  Waiting...`)
        } })
      },
    })
    if (uploads) steps.push({
      id: 'uploader', title: 'send this machine\'s Claude and Codex sessions there', detail: 'the uploader, as a service of yours',
      ok: async () => { const status = uploaderStatus(installer('uploader', '--check')); return status.ok && status.serverUrl === url() && status.clientId === await clientId() },
      run: async () => {
        const r = installer('uploader', '--server-url', url(), '--client-id', await clientId())
        if (r.err) say(r.err)
        if (r.code !== 0) { const status = uploaderStatus(r); throw new Error(`key ${status.key}, service ${status.service}`) }
      },
    })
  }
  for (const provider of hooks) {
    const keyFile = elsewhere ? join(homedir(), '.learner/device-key.env') : join(ETC, 'agent-key.env')
    steps.push({
      id: `hook-${provider}`, title: `live feedback in ${provider === 'agy' ? 'Antigravity CLI' : 'Claude Code'}`, detail: 'a hook, for every session of this user',
      ok: () => readJson(HOOK_CONFIG).serverUrl === url() && readJson(HOOK_CONFIG).keyFile === keyFile && hookInstall(provider, '--check').code === 0,
      run: () => {
        const r = hookInstall(provider, '--server-url', url(), '--key-file', keyFile)
        if (r.code !== 0) throw new Error(r.err)
      },
    })
  }
  return steps
}

/** `--check` without answers: each part that is here, judged by its own check. */
function installedParts(interactive: boolean): Step[] {
  const never = () => { throw new Error('--check changes nothing') }
  const parts: Step[] = []
  const settings = join(homedir(), '.claude/settings.json')
  const hooks = [existsSync(settings) && /clients\/hook\/src\/index\.ts|\/learner-setup'? hook\b/.test(readFileSync(settings, 'utf8')) && 'claude', 'learner-live' in readJson(join(homedir(), '.gemini/config/hooks.json')) && 'agy'].filter((h) => h !== false)
  if (existsSync(PLACES.current)) {
    const m = machine(undefined, interactive)
    parts.push({ title: 'server on this machine (each part above)', run: never, ok: () => Bun.spawnSync([...m.root, `${m.current}/install`, 'server', '--check'], { stdio: ['inherit', 'inherit', 'inherit'] }).exitCode === 0 })
  }
  for (const provider of hooks) parts.push({ title: `hook in ${provider === 'agy' ? 'Antigravity CLI' : 'Claude Code'}, answered by its server`, run: never, ok: () => { const r = hookInstall(provider, '--check'); if (r.code !== 0) throw new Error(r.out || r.err); return true } })
  if (existsSync(UPLOADER_CONFIG)) parts.push({ title: 'uploader', run: never, ok: () => { const status = uploaderStatus(installer('uploader', '--check')); if (!status.ok) throw new Error(`key ${status.key}, service ${status.service}`); return true } })
  return MAC ? [...parts, ...macToolsHere()] : parts
}

/** The steps for these answers, after everything that can be refused was refused. Reads only. */
async function plan(f: Flags, interactive: boolean): Promise<PlanStep[]> {
  if (!f.server) fail('--server is required (local, ssh, existing or skip); see --help')
  const wrong = conflict(f)
  if (wrong) fail(wrong)
  for (const name of ['public-url', 'server-url'] as const) if (f[name]?.startsWith('http:') && !/^http:\/\/(127\.|localhost|\[::1\])/.test(f[name])) say(`Warning: ${f[name]} is not encrypted: keys and sessions can be read on the way unless the network itself is (a VPN).`)
  if (f.server === 'ssh' && !serverUrl(f)) say(`Without a public URL only ${f['ssh-host']} itself can reach the server.`)
  const m = f.server === 'local' || f.server === 'ssh' ? machine(f['ssh-host'], interactive) : undefined
  const before = words(m?.facts.leftout), without = leftOut(f, before)
  if (m) stateOf = (id) => (before.includes(id) ? 'leftOut' : words(m.facts.parts).includes(id) ? 'installed' : 'new')
  for (const c of offered(f)) if (before.includes(partId(c)) && !f[`without-${partId(c)}`]) {
    const stays = without.includes(partId(c))
    if (stays) f[`without-${partId(c)}`] = true
    say(stays ? `${c.name} stays left out, as this server was set up. --with-${partId(c)} installs it.` : `This server was set up without ${c.name}. It is installed now.`)
  }
  const late = conflict(f) // with what the server remembers
  if (late) fail(late)
  if ((f.server === 'local' || f.server === 'ssh') && !canGrade(f)) {
    f.schedules = 'off' // said to the installer too: a server from before may have it on
    say('Background grading is off on this server: it needs the embedding model. Live feedback works without it.')
  }
  const server = m ? await serverSteps(f, m) : [], here = clientSteps(f, m, interactive)
  // Compiled, everything is inside, and only what stays on this machine needs a lasting place.
  const first = COMPILED ? [] : here.length || (m && !f['release-dir']) ? [dependencies] : []
  return [...first, ...server, ...(COMPILED && (hookList(f.hook).length || f.uploader === 'yes') ? [program] : []), ...here, ...macToolSteps(macFeatures(f))]
}

async function approveFlag(f: Flags, interactive: boolean) {
  const wrong = conflict(f)
  if (wrong) fail(wrong)
  await approveCode(machine(f['ssh-host'], interactive), f['approve-code']!)
}

/** What the server has of a part now: `leftOut` (it stays so until --with-<id>), `installed` or `new`; undefined until the machine has answered. */
let stateOf: (id: string) => 'leftOut' | 'installed' | 'new' | undefined = () => undefined
/** What this choice of server needs first, and what is always installed there. */
function basis(f: Flags | undefined): { needs: string[]; base: { name: string; cost: string } | null } {
  const name = 'API, worker and web app', linux = ['Linux with systemd, on x86_64 or aarch64', 'root, or sudo without a password', 'Postgres 17 with pgvector']
  if (f?.server === 'existing') return { needs: ['its URL'], base: null }
  if (f?.server === 'local' && MAC) return { needs: ['Apple silicon', 'Homebrew, or a Postgres 17 that runs'], base: { name: `${name}, with Postgres 17 from Homebrew if there is none`, cost: 'about 120 MB to download, and 80 MB more for Postgres' } }
  const base = { name, cost: 'about 130 MB to download and 280 MB of disk' }
  if (f?.server === 'local') return { needs: linux, base }
  if (f?.server === 'ssh') return { needs: ['SSH access with your own key', ...linux, 'a URL where this machine reaches the server, for its feedback and sessions'], base }
  return { needs: [], base: null }
}
/**
 * What the app shows for this choice of server: `basis`; each part it offers, those left out too; the parts that server
 * cannot have; and grading, which can be on only with the parts it requires.
 */
function choices(f: Flags | undefined) {
  const { needs, base } = basis(f), parts = f ? offered(f) : []
  return {
    needs, base, grading: GRADING,
    parts: parts.map((c) => ({ id: partId(c), name: c.name, cost: c.cost, needs: c.needs, without: c.without, state: stateOf(partId(c)) })),
    unavailable: base ? linuxComponents.filter((c) => !parts.some((p) => partId(p) === partId(c))).map((c) => ({ id: partId(c), name: c.name, without: c.without })) : [],
  }
}

/** `--json`, the app's way in (contract: ALL-443). Whatever happens is said in JSON, on stdout, and nothing else is. */
async function json(argv: string[]) {
  const print = (value: object) => console.log(JSON.stringify(value))
  const planning = argv.includes('--dry-run')
  let f: Flags | undefined
  const result = (ok: boolean, problem: string | null) => print({ event: 'result', ok, serverUrl: (f && serverUrl(f)) ?? null, problem })
  try {
    f = parseArgs({ args: argv, options: OPTIONS }).values
    if (f.check || (!planning && !f.yes && !f['approve-code'])) fail('--json goes with --dry-run, --yes or --approve-code')
    if (planning) {
      const notes: string[] = [], steps: object[] = []
      say = (line) => { notes.push(line) }
      sendOutputTo(() => {}) // reads print nothing; if one does, it is not part of the plan
      await runSteps(await plan(f, false), 'dry-run', (step, state) => {
        if (state !== 'checking') steps.push({ id: step.id, title: step.title, detail: `${state === 'ok' ? 'Already in place. ' : ''}${step.detail ?? ''}`.trim() })
      })
      return print({ ok: true, steps, notes, ...choices(f) })
    }
    say = (line) => print({ event: 'log', line: line.trim() })
    sendOutputTo((line) => print({ event: 'log', line: Bun.stripANSI(line) })) // Homebrew colours its lines here too
    const states: Partial<Record<State, string>> = { checking: 'start', ok: 'done', done: 'done', failed: 'failed' }
    if (f['approve-code']) await approveFlag(f, false)
    else await runSteps(await plan(f, false), 'apply', (step, state, reason) => {
      if (states[state]) print({ event: 'step', id: step.id, state: states[state], message: state === 'ok' ? 'already in place' : reason })
    })
    result(true, null)
  } catch (error) {
    const problem = (error as Error).message
    if (planning) print({ ok: false, problem, ...choices(f) })
    else result(false, problem)
    process.exitCode = 1
  }
}

async function main() {
  const argv = process.argv.slice(2)
  if (COMPILED && argv[0]! in CLIENTS) return client(argv[0] as keyof typeof CLIENTS, argv.slice(1))
  if (argv.includes('--json')) return json(argv)
  let flags: Flags
  try { flags = parseArgs({ args: argv, options: OPTIONS }).values } catch (error) { return fail(`${(error as Error).message}\n\n${HELP}`) }
  if (flags.help) return console.log(HELP)
  const mode: Mode = flags.check ? 'check' : flags['dry-run'] ? 'dry-run' : 'apply'
  const interactive = Boolean(process.stdin.isTTY) && !flags.yes
  if (flags['approve-code'] !== undefined) return approveFlag(flags, interactive)
  const answered = flags.server ?? flags.hook ?? flags.uploader ?? flags['mac-features']
  if (mode === 'check' && !answered) {
    const parts = installedParts(interactive)
    if (!parts.length) return console.log('Nothing of Learner is installed on this machine by this setup.')
    process.exitCode = await runSteps(parts, mode) ? 1 : 0
    return
  }
  if (interactive && mode !== 'check') flags = questions(flags)
  const steps = await plan(flags, interactive)
  if (!steps.length) return console.log('Nothing is asked for, so there is nothing to do.')

  if (mode === 'apply' && !flags.yes) {
    console.log(`\nThe plan (a step that is already done is left alone):\n${steps.map((s) => `  - ${describe(s)}`).join('\n')}`)
    if (!interactive) fail('nothing was done: without a terminal to confirm on, this needs --yes')
    if (!confirm('\nGo ahead?')) return
  }
  const pending = await runSteps(steps, mode, asLines())
  if (mode === 'check') process.exitCode = pending ? 1 : 0
  else if (mode === 'apply') console.log(`${pending ? 'Setup finished.' : 'Everything was already set up; nothing was changed.'}${COMPILED ? '' : `\n${APP}`}`)
}

if (import.meta.main) await main().catch((error: Error) => { console.error(`setup: ${error.message}`); process.exit(1) })
