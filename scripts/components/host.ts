/**
 * The machine a server is installed on, as the installer and its components (index.ts) read and change it.
 * Only Node's modules and steps.ts are imported here and in every component: release.ts, and through it setup.ts,
 * reads the list on a fresh clone, before `bun install`.
 */
import { createHash } from 'node:crypto'
import { chmodSync, chownSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { read, sh } from '../steps.js'

/** Settings and keys; on a Mac (server-install-macos.ts) everything the server has. */
export const ETC = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/Learner') : '/etc/learner', SETTINGS = `${ETC}/learner.env`
/** The parts this server was set up without, an id per line, for later runs. Not a secret: setup.ts reads it before it is root. */
export const LEFT_OUT = `${ETC}/left-out`
export const words = (list = '') => list.split(/\s+/).filter(Boolean)
/** The first line of every unit this installer writes; it never replaces one without it. */
export const MARK = '# Written by the Learner installer (scripts/server-install.ts); run it again instead of editing this file.'

export const parseEnv = (text: string): Record<string, string> =>
  Object.fromEntries([...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => [m[1]!, m[2]!.replace(/^(['"])(.*)\1$/, '$2')]))
export const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
export const envFile = (path: string) => parseEnv(text(path))
export const unitPath = (unit: string) => `/etc/systemd/system/${unit}.service`

/** In a session of its own: Ctrl-C reaches this program, which then stops in order, and not the command it waits for. */
export const alone = (...cmd: string[]) => ['setsid', '--wait', ...cmd]
export const systemctl = (...args: string[]) => sh(alone('systemctl', ...args))
export const active = (unit: string) => read(['systemctl', 'is-active', '--quiet', unit]).code === 0
/** When a unit last started, in seconds: one started before its files last changed still runs on the old ones. */
export const startedAt = (unit: string) => Number(read(['systemctl', 'show', '-P', 'ActiveEnterTimestamp', '--timestamp=unix', unit]).out.replace('@', ''))
export async function until(what: string, probe: () => boolean | Promise<boolean>, signal?: AbortSignal, timeoutMs = 180_000) {
  for (const deadline = Date.now() + timeoutMs; !(await probe()); await Bun.sleep(500)) {
    signal?.throwIfAborted()
    if (read(['systemctl', 'is-failed', '--quiet', what]).code === 0) throw new Error(`${what} does not start: journalctl -u ${what}`)
    if (Date.now() > deadline) throw new Error(`${what} is not healthy after ${timeoutMs / 1000} s: journalctl -u ${what}`)
  }
}

/** SQL as this machine's `postgres` superuser. It goes to stdin, so it may hold a secret. */
export const psql = (sql: string, database = 'postgres') => read(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-Atq', '-d', database], { input: sql, cwd: '/' })
export const sqlOk = (sql: string, database?: string) => { const r = psql(sql, database); if (r.code !== 0) throw new Error(`psql: ${r.err}`); return r.out }

/** Is this LEARNER_HABITS_DATABASE_URL the one the installer made (habits.ts)? */
export const ownHabits = (url = '') => /^postgres:\/\/learner_habits:[0-9a-f]+@127\.0\.0\.1:5432\/habits$/.test(url)

/** Set or replace only `keys` in an env file's text; every other line stays byte for byte. */
export function mergeEnv(text: string, env: Record<string, string>): string {
  const lines = text.split('\n')
  const seen = new Set<string>()
  const merged = lines.map((line) => {
    const key = line.match(/^([A-Z0-9_]+)=/)?.[1]
    if (key && key in env) { seen.add(key); return `${key}=${env[key]}` }
    return line
  })
  const missing = Object.entries(env).filter(([k]) => !seen.has(k)).map(([k, v]) => `${k}=${v}`)
  const body = merged.join('\n').replace(/\n*$/, '')
  return `${body}${body ? '\n' : ''}${missing.join('\n')}${missing.length ? '\n' : ''}`
}

/** A file only root reads, complete from the first moment it has its name. */
export function writeSecret(path: string, content: string, owner?: { uid: number; gid: number }) {
  writeFileSync(`${path}.tmp`, content, { mode: 0o600 })
  chmodSync(`${path}.tmp`, 0o600)
  if (owner) chownSync(`${path}.tmp`, owner.uid, owner.gid)
  renameSync(`${path}.tmp`, path)
}
export const portFree = (port: number) => new Promise<boolean>((resolve) => {
  const probe = createServer().once('error', () => resolve(false))
  probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => probe.close(() => resolve(true)))
})

/** Download `url` to `file`, and refuse it unless it has this checksum. */
export async function download(url: string, file: string, sha256: string, headers: Record<string, string> = {}) {
  try {
    const response = await fetch(url, { headers }).catch((error: Error) => { throw new Error(`cannot download ${url}: ${error.message}`) })
    if (!response.ok || !response.body) throw new Error(`cannot download ${url}: HTTP ${response.status}`)
    const hash = createHash('sha256'), out = Bun.file(file).writer()
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) { hash.update(chunk); out.write(chunk); await out.flush() }
    await out.end()
    if (hash.digest('hex') !== sha256) throw new Error(`${url} is not the file this release expects (its checksum differs)`)
  } catch (error) { rmSync(file, { force: true }); throw error }
}
