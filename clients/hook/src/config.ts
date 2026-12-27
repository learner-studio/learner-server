import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { createLearnerClient } from '@learner/contract'

/**
 * Where the hook finds its server, key, settings and local state: under the
 * running user's `~/.claude`, so the same hook serves the server's own box and
 * a paired Mac. Every path can be overridden by env, so tests and a second
 * install never share state with the live hook.
 */
export const paths = {
  get config() { return process.env.LEARNER_HOOK_CONFIG ?? `${homedir()}/.claude/learning-hook.json` },
  get traceDir() { return process.env.LEARNER_HOOK_TRACE_DIR ?? `${homedir()}/.claude/learner-hook-traces` },
  /** Where the release candidate is: written when Learner RC pairs, or by `learner-setup`. */
  get rcConfig() { return join(dirname(this.config), 'learning-hook-rc.json') },
  /** The choice for every chat with none of its own, and the folder of the chats' own choices. */
  get target() { return join(dirname(this.config), 'hook-target.json') },
  get targets() { return join(dirname(this.config), 'hook-targets') },
}

/** The Learners a chat can use: `dev` is the person's usual server and real data, `rc` the release candidate. */
export const targets = ['dev', 'rc'] as const
export type Target = (typeof targets)[number]
const isChat = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)
/** Choices of the newest chats are kept. An old chat goes back to dev. */
const KEPT = 200

const written = (target: string) => JSON.stringify({ target }) + '\n'
/** The Learner a file names, or null without the file. A damaged file never means the real data. */
function chosenIn(file: string): Target | null {
  let text
  try { text = readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  // Compared whole, as only `chooseTarget` writes it.
  const target = targets.find((name) => text === written(name))
  if (target) return target
  throw new Error(`${file} does not name a Learner, so nothing was sent. Choose again with \`bun run hook:target\`.`)
}

/**
 * Which Learner these chats use. `LEARNER_HOOK_TARGET` comes first, then the first chat with a
 * choice of its own, then the choice for every chat, then dev.
 */
export function targetOf(chats: (string | undefined)[] = [], env: Record<string, string | undefined> = process.env): Target {
  const fixed = env.LEARNER_HOOK_TARGET
  if (fixed) {
    const target = targets.find((name) => name === fixed)
    if (!target) throw new Error('LEARNER_HOOK_TARGET is neither dev nor rc, so nothing was sent.')
    return target
  }
  for (const id of chats.filter(isChat)) {
    const target = chosenIn(join(paths.targets, id + '.json'))
    if (target) return target
  }
  return chosenIn(paths.target) ?? 'dev'
}

/** Chooses the Learner of one chat, or without a chat that of every chat with no choice of its own. */
export function chooseTarget(target: string, chat?: string) {
  if (!targets.some((name) => name === target)) throw new Error('Choose dev or rc.')
  if (chat !== undefined && !isChat(chat)) throw new Error('That is not a chat ID.')
  const folder = paths.targets
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(chat === undefined ? paths.target : join(folder, chat + '.json'), written(target), { mode: 0o600 })
  const age = (name: string) => statSync(join(folder, name), { throwIfNoEntry: false })?.mtimeMs ?? 0
  const names = readdirSync(folder).filter((name) => name !== chat + '.json')
  if (names.length >= KEPT)
    for (const name of names.sort((a, b) => age(b) - age(a)).slice(KEPT - 1)) rmSync(join(folder, name), { force: true })
}

/** Every choice made, for `bun run hook:target status`. */
export function choices() {
  const names = existsSync(paths.targets) ? readdirSync(paths.targets) : []
  return {
    everyChat: chosenIn(paths.target) ?? 'dev',
    chats: Object.fromEntries(names.map((name) => [name.replace(/\.json$/, ''), chosenIn(join(paths.targets, name))])),
  }
}

let chat: string | undefined
/** Everything this process sends from here on goes to the Learner of this chat. */
export const inChat = (sessionId: string) => { chat = sessionId }
/** The Learner of the chat that is asking now. */
export const currentTarget = () => targetOf([chat, process.env.CLAUDE_CODE_SESSION_ID])

/**
 * `serverUrl` and `keyFile` let one settings file point a hook at a remote
 * Learner; the env variables still win, so tests and a second install never
 * touch it. `keyCommand` (an argv, never a shell line) prints the key instead,
 * for a machine whose key lives in a secret store (the Mac's Keychain).
 * `submitCommand` is the `--submit` line the model is told to run, for an
 * install whose hook is not at the default path.
 */
export const Config = z.object({
  foundationFirst: z.boolean(), timeoutMs: z.number().int().min(500).max(5000), liveFeedback: z.boolean().default(false),
  serverUrl: z.string().url().optional(), keyFile: z.string().optional(),
  keyCommand: z.array(z.string().min(1)).min(1).optional(), submitCommand: z.string().min(1).optional(),
})
export const loadConfig = async () => Config.parse(JSON.parse(await readFile(paths.config, 'utf8')))
const Connection = Config.pick({ serverUrl: true, keyFile: true, keyCommand: true })
/**
 * Where the current chat's Learner is and how to get its key. Dev's settings never depend on the
 * rest of its file parsing. The release candidate has only its own file: dev's environment
 * variables and defaults never apply to it, so a chat on `rc` cannot reach the real data.
 */
export async function connection(): Promise<{ serverUrl: string; key?: string; keyFile?: string; keyCommand?: string[] }> {
  if (currentTarget() === 'rc') {
    const { data } = Connection.safeParse(await readFile(paths.rcConfig, 'utf8').then(JSON.parse).catch(() => null))
    if (!data?.serverUrl || !(data.keyFile || data.keyCommand))
      throw new Error(`This chat uses the release candidate, but ${paths.rcConfig} does not say where it is, so nothing was sent. Pair Learner RC, or go back with \`bun run hook:target dev\`.`)
    return { ...data, serverUrl: data.serverUrl }
  }
  const parsed = Connection.safeParse(await readFile(paths.config, 'utf8').then(JSON.parse).catch(() => ({})))
  const file = parsed.success ? parsed.data : {}
  return {
    serverUrl: process.env.LEARNER_URL ?? file.serverUrl ?? 'http://127.0.0.1:3010',
    key: process.env.LEARNER_API_KEY,
    keyCommand: process.env.LEARNER_HOOK_KEY_FILE ? undefined : file.keyCommand,
    keyFile: process.env.LEARNER_HOOK_KEY_FILE ?? file.keyFile ?? '/etc/learner/agent-key.env',
  }
}
export const serverUrl = async () => (await connection()).serverUrl

/** `LEARNER_API_KEY=…` from the key file; the value never leaves this process except as the request header. */
async function apiKey() {
  const { key: fromEnv, keyFile, keyCommand } = await connection()
  if (fromEnv) return fromEnv
  if (keyCommand) {
    // The command's own output and errors never reach the hook's output: only "unavailable" does.
    const key = await promisify(execFile)(keyCommand[0]!, keyCommand.slice(1), { timeout: 3000 }).then((r) => r.stdout.trim(), () => '')
    if (!key) throw new Error('Learning credential unavailable')
    return key
  }
  const text = await readFile(keyFile ?? '', 'utf8').catch(() => '')
  const key = text.match(/^LEARNER_API_KEY=(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '')
  if (!key) throw new Error('Learning credential unavailable')
  return key
}

let client: ReturnType<typeof createLearnerClient> | undefined
export async function learner() {
  client ??= createLearnerClient({ baseUrl: await serverUrl(), apiKey: await apiKey() })
  return client
}
