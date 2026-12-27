/**
 * What a server on a Mac is made of: launchd agents of the user who installs it, and files that are fetched by their
 * checksum. server-install-macos.ts and the parts beside the server (index.ts) share it. Imports as in host.ts.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { read, sh } from '../steps.js'
import { ETC as HOME } from './host.js'

export const LOGS = join(homedir(), 'Library/Logs/Learner'), SERVICE = join(HOME, 'learner-service')
export const MARK = 'Written by the Learner installer (scripts/server-install-macos.ts); run it again instead of editing this file.'
export const DOMAIN = `gui/${process.getuid?.()}`
export const label = (name: string) => `app.learner.server.${name}`
export const agentPath = (name: string) => join(homedir(), 'Library/LaunchAgents', `${label(name)}.plist`)

/**
 * What launchd starts: learner-service NAME "ENV FILES" COMMAND... launchd has no EnvironmentFile and an agent's plist
 * is no place for a secret, so this reads the env files, each value as it stands (nothing in it is expanded).
 */
export const SERVICE_SCRIPT = `#!/bin/sh
# ${MARK}
dir=$(dirname "$0"); name=$1; files=$2; shift 2
for file in $files; do
  [ -f "$dir/$file" ] || continue
  while IFS= read -r line || [ -n "$line" ]; do
    key=\${line%%=*}; value=\${line#*=}
    case $line in [A-Z]*=*) ;; *) continue ;; esac
    case $key in *[!A-Z0-9_]*) continue ;; esac
    case $value in \\"*\\") value=\${value#?}; value=\${value%?} ;; \\'*\\') value=\${value#?}; value=\${value%?} ;; esac
    export "$key=$value"
  done < "$dir/$file"
done
log="$HOME/Library/Logs/Learner/$name.log"
[ "$(stat -f %z "$log" 2>/dev/null || echo 0)" -gt 52428800 ] && mv -f "$log" "$log.1"
exec "$@" >> "$log" 2>&1
`

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export interface Agent {
  command: readonly string[]
  /** Its env files, by name in Application Support/Learner. */
  files: readonly string[]
  env: Record<string, string>
  cwd?: string
  /** Yields the processor to what the person does. */
  nice?: number
  /** launchd gives 256. */
  openFiles?: number
}
/** A launchd agent: starts at each login, and again when it fails. launchd ends the job's process group only. */
export const agentFile = (name: string, a: Agent) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK} -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(name)}</string>
  <key>ProgramArguments</key><array>${[SERVICE, name, a.files.join(' '), ...a.command].map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(a.cwd ?? HOME)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(a.env).map(([key, value]) => `    <key>${key}</key><string>${xml(value)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ExitTimeOut</key><integer>60</integer>${a.nice ? `\n  <key>Nice</key><integer>${a.nice}</integer>` : ''}${a.openFiles ? ['Soft', 'Hard'].map((kind) => `\n  <key>${kind}ResourceLimits</key><dict><key>NumberOfFiles</key><integer>${a.openFiles}</integer></dict>`).join('') : ''}
  <key>StandardErrorPath</key><string>${xml(join(LOGS, 'launchd.log'))}</string>
</dict>
</plist>
`

/** The job as launchd has it; undefined when it is not loaded. */
export function job(name: string) {
  const r = read(['launchctl', 'print', `${DOMAIN}/${label(name)}`])
  if (r.code !== 0) return undefined
  const field = (key: string) => r.out.match(new RegExp(`^\\t${key} = (.+)$`, 'm'))?.[1]
  return { pid: Number(field('pid')) || undefined, runs: Number(field('runs') ?? 0), lastExit: field('last exit code') }
}
/** When the job's process started, in seconds; NaN when it does not run. */
export const startedAt = (name: string) => { const pid = job(name)?.pid; return pid ? Date.parse(read(['ps', '-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' } }).out) / 1000 : NaN }
export async function unload(name: string) {
  read(['launchctl', 'bootout', `${DOMAIN}/${label(name)}`])
  // bootout returns before the process has ended (ExitTimeOut, then SIGKILL).
  for (const deadline = Date.now() + 75_000; job(name); await Bun.sleep(250)) if (Date.now() > deadline) throw new Error(`${label(name)} does not stop`)
}
export async function load(name: string) {
  await unload(name)
  read(['launchctl', 'enable', `${DOMAIN}/${label(name)}`])
  // Just after a bootout launchd can still refuse the same label.
  for (const deadline = Date.now() + 15_000; ; await Bun.sleep(500)) {
    const r = read(['launchctl', 'bootstrap', DOMAIN, agentPath(name)])
    if (r.code === 0) return
    if (Date.now() > deadline) throw new Error(`launchd does not take ${label(name)}: ${r.err}`)
  }
}
export async function until(name: string, probe: () => boolean | Promise<boolean>, signal?: AbortSignal, timeoutMs = 180_000) {
  const log = join(LOGS, `${name}.log`)
  for (const deadline = Date.now() + timeoutMs; !(await probe()); await Bun.sleep(500)) {
    signal?.throwIfAborted()
    const now = job(name)
    if (!now || now.runs > 4) throw new Error(`${name} does not start (last exit code ${now?.lastExit ?? 'unknown'}): see ${log}`)
    if (Date.now() > deadline) throw new Error(`${name} is not healthy after ${timeoutMs / 1000} s: see ${log}`)
  }
}

/** A file, complete from the first moment it has its name. */
export function put(path: string, content: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.tmp`, content, { mode })
  renameSync(`${path}.tmp`, path)
}

/** Download an archive, refuse it unless it has this checksum, and unpack it into `dir` without its `strip` leading directories. */
export async function fetchInto(dir: string, o: { url: string; sha256: string; strip?: number; headers?: Record<string, string> }) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, '.download')
  try {
    const response = await fetch(o.url, { headers: o.headers ?? {} }).catch((error: Error) => { throw new Error(`cannot download ${o.url}: ${error.message}`) })
    if (!response.ok || !response.body) throw new Error(`cannot download ${o.url}: HTTP ${response.status}`)
    const hash = createHash('sha256'), out = Bun.file(file).writer()
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) { hash.update(chunk); out.write(chunk); await out.flush() }
    await out.end()
    if (hash.digest('hex') !== o.sha256) throw new Error(`${o.url} is not the file this release expects (its checksum differs)`)
    await sh(['tar', '-xzf', file, '-C', dir, '--strip-components', String(o.strip ?? 1)])
  } finally { rmSync(file, { force: true }) }
}

export const built = (dir: string) => existsSync(join(dir, 'COMPLETE'))
/** Fill `dir`, which is there whole or not at all: one that was cut short is made again. */
export async function buildOnce(dir: string, work: () => Promise<void>) {
  rmSync(dir, { recursive: true, force: true })
  try { await work() } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
  writeFileSync(join(dir, 'COMPLETE'), '')
}
