/**
 * What the Mac features of the app need beside it (setup.ts --mac-features). `imports`: Node and ai-vault, which reads
 * the data export a person requests from ChatGPT or Claude (`ai-vault import`: no browser, no sign-in). `chats`: the same
 * and ai-vault's browser, for the hourly fetch with the person's own sign-in. A tool that is already here is left alone. Coaching and capture need screenpipe, which the user installs; the app says so when it
 * is missing (apps/desktop/README.md), and setup has no part in it.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { read, sh, type Step } from './steps.js'

export const MAC_FEATURES = ['imports', 'chats']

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
  id: 'ai-vault', title: 'ai-vault, which reads your ChatGPT and Claude data exports',
  detail: `${VAULT} from npm (open source, not made by Learner) into ${VAULT_DIR}, about 70 MB. It turns the export file you request from ChatGPT or Claude into the chats the app sends to your server. No browser and no sign-in`,
  ok: () => find('ai-vault') !== undefined,
  // Its install script downloads a browser and hides a failed download, so no install script runs; the browser is its own step.
  run: () => sh([find('npm') ?? 'npm', 'install', '--global', '--prefix', VAULT_DIR, '--ignore-scripts', `--before=${VAULT_DAY}`, '--no-audit', '--no-fund', VAULT], { env: env() }),
}
const chatBrowser: Step & { id: string } = {
  id: 'chat-browser', title: 'a browser for ai-vault, which fetches new chats every hour with your own sign-in',
  detail: 'The Chromium browser ai-vault uses, about 300 MB to download. With it ai-vault signs in to ChatGPT and Claude as you: when you sign it in, the app copies those two sign-ins (cookies) from your browser, '
    + 'and ai-vault keeps them on this Mac, in ~/.ai-vault. Whoever can read that folder can use those accounts. Automated access is against the consumer terms of both ChatGPT and Claude, so you use it at your own account\'s risk',
  ok: () => { const cli = find('ai-vault'); return cli !== undefined && (!cli.startsWith(VAULT_DIR) || chromiumHere()) },
  run: () => sh(playwright(), { env: env() }),
}

/** The steps for these features. */
export const macToolSteps = (features: string[]): (Step & { id: string })[] => (features.length ? [node, aiVault, ...(features.includes('chats') ? [chatBrowser] : [])] : [])
/** For `--check` without answers: the tools that are here. */
export const macToolsHere = () => macToolSteps(find('ai-vault') ? ['imports'] : [])
