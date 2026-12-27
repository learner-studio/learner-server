// What the Mac release scripts share: the app GitHub built, and where a signed one is kept.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { channels } from '../release/channel.ts'

export type Channel = 'release' | 'rc'
/** Written by the workflow beside the app it built. */
export type Manifest = {
  commit: string
  version: string
  file: string
  sha256: string
  /** Only a release candidate says so. */
  channel?: string
}
export type Run = { headSha: string; conclusion: string; workflowName: string }

export const root = resolve(import.meta.dirname, '../..')
/** The workflow that builds each app. Its name is read from the file, so a rename there needs nothing here. */
export const workflowFile = { release: 'release.yml', rc: 'rc.yml' }
export function workflowName(channel: Channel, text = readFileSync(join(root, '.github/workflows', workflowFile[channel]), 'utf8')) {
  const name = /^name:[ \t]*(.+)$/m.exec(text)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2')
  // GitHub calls a workflow with no name by its path.
  return name || `.github/workflows/${workflowFile[channel]}`
}

/** A value the owner's Mac gives: the repository holds no team, certificate or profile name. */
export function need(name: string, env: Record<string, string | undefined> = process.env) {
  const value = env[name]
  if (!value) throw new Error(`Set ${name} first. See docs/mac-release.md.`)
  return value
}

/** Runs a program and gives what it printed. A failure stops the release. */
export function run(program: string, args: string[], env?: Record<string, string>) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } })
  // The arguments can name a key, so only the program is said.
  if (result.status !== 0) throw new Error(`${program} ${args[0] ?? ''} failed.\n${result.stdout ?? ''}${result.stderr ?? result.error}`)
  return result.stdout.trim()
}

export const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Inside a signed app: the file that names the commit it was built from. */
export const commitFile = 'Contents/Resources/build-commit'
/** Where a signed disk image is kept, from the root of the checkout. The release's has the name it is published under. */
export const signedImage = (channel: Channel, version: string, commit: string) =>
  `.deploy/mac/${channels[channel].file}-${version}-${channel === 'release' ? 'arm64' : commit.slice(0, 7)}.dmg`

/** Throws unless the folder holds the app that this run built from its commit. */
export function checkBuild(found: Run, folder: string, channel: Channel, workflow = workflowName(channel)) {
  if (found.workflowName !== workflow || found.conclusion !== 'success') throw new Error(`That is not a successful run of “${workflow}”.`)
  const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as Manifest
  if (manifest.commit !== found.headSha) throw new Error('The downloaded app was built from another commit than the run says.')
  if ((manifest.channel ?? 'release') !== channel) throw new Error(`That run built the ${manifest.channel ?? 'release'} and not the ${channel}.`)
  if (!/^[\w.-]+$/.test(manifest.file)) throw new Error('The manifest names a strange file.')
  if (sha256(join(folder, manifest.file)) !== manifest.sha256) throw new Error('The downloaded app does not match its checksum.')
  return manifest
}
