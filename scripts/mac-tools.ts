/**
 * What the Mac features of the app need beside it (setup.ts --mac-features): ai-vault for the chat export, screenpipe
 * for coaching and capture. A tool that is already here is left alone.
 *
 * screenpipe is its publisher's: the user downloads it, accepts its terms and signs in. Setup opens the page, waits,
 * and checks who signed the app; it never downloads, starts or changes screenpipe.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import expected from '../apps/desktop/config/screenpipe-settings.json'
import { read, sh, type Step } from './steps.js'

export const MAC_FEATURES = ['coach', 'capture', 'chats']

// ---------------------------------------------------------------- ai-vault
const NODE = { version: 'v24.24.0', sha256: { arm64: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14', x64: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272' } as Record<string, string> }
const NODE_DIR = join(homedir(), '.learner/node'), VAULT_DIR = join(homedir(), '.learner/ai-vault')
const VAULT = 'ai-vault@3.5.1'
/** Its dependencies as they were on this day. */
const VAULT_DAY = '2026-12-20'

/** Where the helper looks for programs, in its order (apps/desktop/menu-bar-app/Core.swift, toolPath). */
function toolPath(): string[] {
  const home = homedir(), nvm = join(home, '.nvm/versions/node')
  const versions = existsSync(nvm) ? readdirSync(nvm).sort().reverse().map((v) => join(nvm, v, 'bin')) : []
  return [join(NODE_DIR, 'bin'), join(VAULT_DIR, 'bin'), ...versions, join(home, '.local/bin'), join(home, '.bun/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
}
const find = (program: string) => toolPath().map((dir) => join(dir, program)).find((path) => { try { accessSync(path, constants.X_OK); return true } catch { return false } })
const env = () => ({ PATH: toolPath().join(':') })

const node: Step & { id: string } = {
  id: 'node', title: 'Node, which ai-vault runs on', detail: `Node ${NODE.version} from nodejs.org, about 50 MB, checked against its published checksum; into ${NODE_DIR}, for Learner only`,
  ok: () => { const path = find('node'); return path !== undefined && Number(read([path, '-p', 'process.versions.node']).out.split('.')[0]) >= 18 },
  run: async () => {
    const name = `node-${NODE.version}-darwin-${process.arch}`
    mkdirSync(dirname(NODE_DIR), { recursive: true, mode: 0o700 })
    const work = mkdtempSync(`${NODE_DIR}.partial-`)
    try {
      const archive = join(work, 'node.tar.gz')
      await sh(['curl', '-fsSL', '--retry', '3', '-o', archive, `https://nodejs.org/dist/${NODE.version}/${name}.tar.gz`])
      if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== NODE.sha256[process.arch]) throw new Error('the Node that was downloaded is not the published file. It was not used')
      await sh(['tar', '-xzf', archive, '-C', work])
      rmSync(NODE_DIR, { recursive: true, force: true })
      renameSync(join(work, name), NODE_DIR)
    } finally { rmSync(work, { recursive: true, force: true }) }
  },
}

/** ai-vault's own browser: Playwright's, at the version ai-vault came with. */
const playwright = (...args: string[]) => [find('node')!, join(VAULT_DIR, 'lib/node_modules/ai-vault/node_modules/playwright/cli.js'), 'install', ...args, 'chromium']
function chromiumHere() {
  const places = [...read(playwright('--dry-run')).out.matchAll(/Install location:\s+(.+)/g)].map((m) => m[1]!.trim())
  return places.length > 0 && places.every((dir) => existsSync(join(dir, 'INSTALLATION_COMPLETE')))
}
const aiVault: Step & { id: string } = {
  id: 'ai-vault', title: 'ai-vault, which exports your ChatGPT and Claude chats',
  detail: `${VAULT} from npm (open source, not made by Learner) into ${VAULT_DIR}, and the Chromium browser it uses, about 330 MB to download. `
    + 'It works with your own ChatGPT and Claude accounts: when you sign it in, the app copies those two sign-ins from your browser, and ai-vault keeps them on this Mac, in ~/.ai-vault. Whoever can read that folder can use those accounts',
  ok: () => { const cli = find('ai-vault'); return cli !== undefined && (!cli.startsWith(VAULT_DIR) || chromiumHere()) },
  run: async () => {
    // Its install script hides a failed browser download, so no install script runs and the download is a command here.
    await sh([find('npm') ?? 'npm', 'install', '--global', '--prefix', VAULT_DIR, '--ignore-scripts', `--before=${VAULT_DAY}`, '--no-audit', '--no-fund', VAULT], { env: env() })
    await sh(playwright(), { env: env() })
  },
}

// ---------------------------------------------------------------- screenpipe
const APP = '/Applications/screenpipe.app'
const PAGE = 'https://screenpipe.com/how-to-install'
/** Who signs the publisher's own builds, read from its download of 2.7.228. */
const SIGNER = 'anchor apple generic and identifier "screenpi.pe" and certificate leaf[subject.OU] = "URFF7QHPUR"'
const TESTED = expected._screenpipe_app_version
/** What the coach's timing depends on, of the settings it was tested with; the rest is the user's own business. */
const SETTINGS = ['transcriptionMode', 'audioTranscriptionEngine', 'audioChunkDuration', 'meetingLiveTranscriptionEnabled'] as const

function signed(app = APP): boolean {
  if (!existsSync(app)) return false
  const { code, err } = read(['codesign', '--verify', '--deep', `-R=${SIGNER}`, app])
  if (code !== 0) throw new Error(`${app} is not the publisher's own build: ${err.split('\n')[0]}`)
  return true
}

/** What to know about the screenpipe that is here. */
function notes(): string[] {
  const version = read(['/usr/libexec/PlistBuddy', '-c', 'Print :CFBundleShortVersionString', `${APP}/Contents/Info.plist`]).out
  let live: Record<string, unknown> | undefined
  try { live = JSON.parse(readFileSync(join(homedir(), '.screenpipe/store.bin'), 'utf8')).settings } catch { /* newer versions encrypt it */ }
  const wrong = SETTINGS.filter((key) => live?.[key] !== expected.settings[key])
  return [
    `screenpipe ${version} is installed${version === TESTED ? '' : `; coaching was tested with ${TESTED}, so its timing may differ`}.`,
    ...(wrong.length ? [`For coaching, ${live ? 'change' : 'check'} these in screenpipe's own Settings (Learner does not change them): ${wrong.map((key) => `${key} = ${expected.settings[key]}`).join(', ')}.`] : []),
  ]
}

const screenpipe = (say: (line: string) => void): Step & { id: string } => ({
  id: 'screenpipe', title: 'screenpipe, which coaching and capture listen through',
  detail: `you install it yourself: setup opens ${PAGE} (about 150 MB) and waits, or you skip it. It records this Mac's screen and sound. It is another company's product, with its own terms, account and perhaps a paid plan. Setup only checks that the app is signed by its publisher`,
  ok: () => signed(),
  run: async () => {
    await sh(['open', PAGE])
    say('Install screenpipe from the page that opened, open it, and sign in. Waiting for it; Enter skips.')
    // A line on stdin skips, and so does its end: then nobody is there to wait for.
    const input = Bun.stdin.stream().getReader()
    let skip = false, problem = ''
    void input.read().catch(() => {}).then(() => { skip = true })
    try {
      for (;;) {
        // While it is being copied the signature is not whole yet: look again.
        try { if (signed()) break } catch (error) { problem = (error as Error).message }
        if (skip) { if (problem) say(problem); return 'skipped' }
        await Bun.sleep(1000)
      }
    } finally { await input.cancel().catch(() => {}) }
    notes().forEach(say)
  },
})

/** The steps for these features, the one that waits for a person last. */
export function macToolSteps(features: string[], say: (line: string) => void): (Step & { id: string })[] {
  const listens = features.includes('coach') || features.includes('capture')
  if (listens && existsSync(APP)) notes().forEach(say)
  return [...(features.includes('chats') ? [node, aiVault] : []), ...(listens ? [screenpipe(say)] : [])]
}
/** For `--check` without answers: the tools that are here. */
export const macToolsHere = () => macToolSteps([...(find('ai-vault') ? ['chats'] : []), ...(existsSync(APP) ? ['capture'] : [])], console.log)
