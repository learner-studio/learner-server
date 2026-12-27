// bun run rc:refresh [--empty | --no-install]
//
// Makes the installed release candidate the newest main: GitHub builds it, release.ts signs and
// notarizes it on this Mac, and Learner RC is replaced and opened again. See docs/mac-release.md.
// It never touches Learner itself, its files, its key-store entry or the hook's own configuration.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { channels } from '../release/channel.ts'
import { commitFile, root, run, signedImage, workflowFile } from './build.ts'

const usage = `bun run rc:refresh [--empty | --no-install]

Builds the newest main as Learner RC, signs it and installs it.
  --empty       start it unpaired: removes only the release candidate's own files, key-store entries and hook file
  --no-install  stop when the disk image is ready`

const { name, identifier, dataFolder, keyServices } = channels.rc
const app = `/Applications/${name}.app`
/** Where the hook reads the candidate's server from, written when the candidate pairs (`paths.rcConfig` in clients/hook/src/config.ts). Dev's is `learning-hook.json`. */
export const hookFile = '.claude/learning-hook-rc.json'
const say = (text: string) => console.log(`• ${text}`)
const short = (commit: string) => commit.slice(0, 7)

export function options(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      empty: { type: 'boolean', default: false },
      'no-install': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.empty && values['no-install']) throw new Error('Use --empty or --no-install, not both: only an installed app is emptied.')
  return { empty: values.empty, install: !values['no-install'], help: values.help }
}

/** The commit an installed release candidate was built from, or null when it does not say. */
export function installedCommit(place = app) {
  const file = join(place, commitFile)
  const commit = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null
}

/** What there is to do. Throws when this checkout is not on the commit that GitHub would build. */
export function plan(now: { head: string; main: string; installed: string | null; empty: boolean }): 'build' | 'empty' | 'nothing' {
  if (now.head !== now.main)
    throw new Error(`This checkout is on ${short(now.head)}, but origin/main is ${short(now.main)}, and only that is built. Push or pull first.`)
  if (now.installed !== now.main) return 'build'
  return now.empty ? 'empty' : 'nothing'
}

/** Gives `folder` back if it is exactly the candidate's own, with no link on the way there. */
export function checkDataFolder(folder: string, home: string) {
  const own = join(home, dataFolder)
  if (folder !== own || dataFolder === channels.release.dataFolder) throw new Error(`Only ${own} is ever emptied, not “${folder}”.`)
  let place = home
  for (const part of dataFolder.split('/')) {
    place = join(place, part)
    if (lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${place} is a link, so nothing was emptied.`)
  }
  return own
}

/** Gives `service` back if it is one of the candidate's own and not one of the app in daily use. */
export function checkKeyService(service: string) {
  if (!keyServices.includes(service) || channels.release.keyServices.includes(service)) throw new Error(`Only ${keyServices.join(' and ')} are ever removed from the key store, not “${service}”.`)
  return service
}

/** Asks until `done` says yes. False when it never did. */
async function until(done: () => boolean, seconds: number, every = 0.5) {
  const end = Date.now() + seconds * 1000
  while (!done()) {
    if (Date.now() > end) return false
    await Bun.sleep(every * 1000)
  }
  return true
}

/** Starts the build and gives its run. GitHub's answer names the run, so no other can be taken for it. */
function startBuild(commit: string) {
  const answer = JSON.parse(
    run('gh', ['api', '--method', 'POST', '-H', 'X-GitHub-Api-Version: 2026-03-10', `repos/{owner}/{repo}/actions/workflows/${workflowFile.rc}/dispatches`, '-f', 'ref=main']) || '{}',
  ) as { workflow_run_id?: number; html_url?: string }
  if (!answer.workflow_run_id) throw new Error('GitHub did not say which run it started. Look for it under Actions.')
  const id = String(answer.workflow_run_id)
  return { id, url: answer.html_url ?? `run ${id}`, commit }
}

async function waitForBuild({ id, url, commit }: ReturnType<typeof startBuild>) {
  let failures = 0
  let ended = ''
  const finished = await until(
    () => {
      let found: { status: string; conclusion: string; headSha: string }
      try {
        found = JSON.parse(run('gh', ['run', 'view', id, '--json', 'status,conclusion,headSha']))
        failures = 0
      } catch (error) {
        // The run is not listed at once, and the network can drop during a long wait.
        if (++failures < 20) return false
        throw new Error(`GitHub does not answer about the build: ${url}`, { cause: error })
      }
      if (found.headSha !== commit) {
        run('gh', ['run', 'cancel', id])
        throw new Error(`main moved on while the build started, so it was cancelled: ${url}`)
      }
      ended = found.conclusion
      return found.status === 'completed'
    },
    3 * 60 * 60,
    20,
  )
  if (!finished) throw new Error(`The build did not finish in three hours: ${url}`)
  if (ended !== 'success') throw new Error(`The build ended with “${ended}”: ${url}`)
}

/** Asking this does not open the app. An app this Mac has never seen is an error, so not running. */
function running() {
  const { stdout } = spawnSync('/usr/bin/osascript', ['-e', `application id "${identifier}" is running`], { encoding: 'utf8' })
  return stdout.trim() === 'true'
}

async function quit() {
  if (running()) {
    say(`Quitting ${name}`)
    run('/usr/bin/osascript', ['-e', `tell application id "${identifier}" to quit`])
  }
  if (!(await until(() => !running(), 60))) throw new Error(`${name} did not quit. Quit it yourself, then try again.`)
}

function checkNotarized(place: string) {
  const result = spawnSync('/usr/sbin/spctl', ['-a', '-vv', place], { encoding: 'utf8' })
  // It answers on the error output, also when all is well.
  if (result.status !== 0 || !result.stderr.includes('source=Notarized Developer ID')) throw new Error(`macOS does not see ${place} as notarized.\n${result.stderr}`)
}

/** The old app stays until the new one is copied whole and checked. */
async function install(image: string, commit: string) {
  say(`Installing ${name}`)
  const mount = mkdtempSync(join(tmpdir(), 'learner-rc-'))
  const next = `/Applications/.${name}.next.app`
  try {
    rmSync(next, { recursive: true, force: true })
    run('/usr/bin/hdiutil', ['attach', image, '-nobrowse', '-readonly', '-mountpoint', mount])
    try {
      run('/usr/bin/ditto', [join(mount, `${name}.app`), next])
    } finally {
      run('/usr/bin/hdiutil', ['detach', mount, '-force', '-quiet'])
    }
    if (installedCommit(next) !== commit) throw new Error('The disk image holds an app from another commit.')
    checkNotarized(next)
    await quit()
    rmSync(app, { recursive: true, force: true })
    renameSync(next, app)
    checkNotarized(app)
  } finally {
    rmSync(next, { recursive: true, force: true })
    // Not recursive: if the image is still attached, nothing in it is touched.
    spawnSync('/bin/rmdir', [mount])
  }
}

/** The candidate's files, its device key and the hook's file for it, so it starts unpaired. */
function emptyData() {
  const { homedir } = userInfo()
  const folder = join(homedir, dataFolder)
  say(`Removing ${folder}, ~/${hookFile} and the key-store entries ${keyServices.join(', ')}`)
  rmSync(checkDataFolder(folder, homedir), { recursive: true, force: true })
  // Not recursive: a link there is removed, not followed.
  rmSync(join(homedir, hookFile), { force: true })
  // By service, whatever the account: one entry goes at a time, and it fails when none is left.
  for (const service of keyServices)
    for (let left = 20; left && spawnSync('/usr/bin/security', ['delete-generic-password', '-s', checkKeyService(service)]).status === 0; left--);
}

async function reopen() {
  say(`Opening ${name}`)
  // A setting in this shell must not reach the app: LEARNER_CONFIG_DIR would move its files.
  const env = { PATH: '/usr/bin:/bin', HOME: userInfo().homedir }
  const opened = spawnSync('/usr/bin/open', ['-g', app], { env, encoding: 'utf8' })
  if (opened.status !== 0) throw new Error(`${name} did not open.\n${opened.stderr}`)
  if (!(await until(running, 60))) throw new Error(`${name} is installed but did not start.`)
  say(`${name} is open`)
}

async function main() {
  const { empty, install: wanted, help } = options(process.argv.slice(2))
  if (help) return console.log(usage)
  if (process.platform !== 'darwin') throw new Error('The release candidate is a Mac app.')
  process.chdir(root)
  run('git', ['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'])
  const commit = run('git', ['rev-parse', 'origin/main'])
  const head = run('git', ['rev-parse', 'HEAD'])
  const todo = plan({ head, main: commit, installed: installedCommit(), empty })
  if (todo !== 'build') {
    say(`${name} is already built from ${short(commit)}, the newest main`)
    if (todo === 'nothing') return
    await quit()
    emptyData()
    return reopen()
  }

  say(`Building ${run('git', ['log', '-1', '--format=%h %s', commit])}`)
  const { version } = JSON.parse(run('git', ['show', `${commit}:package.json`])) as { version: string }
  const build = startBuild(commit)
  say(`Waiting for GitHub: ${build.url}`)
  await waitForBuild(build)

  const signed = spawnSync(process.execPath, ['scripts/mac/release.ts', build.id, '--rc'], { stdio: 'inherit' })
  if (signed.status !== 0) throw new Error(`Signing failed. To repeat only that: bun run release:mac ${build.id} --rc`)
  const image = join(root, signedImage('rc', version, commit))
  if (!existsSync(image)) throw new Error(`There is no disk image at ${image}.`)
  if (!wanted) return
  await install(image, commit)
  if (empty) emptyData()
  await reopen()
}

if (import.meta.main)
  await main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
