// Signs the Mac app for distribution, from the inside out, with the hardened runtime:
//   bun run sign:mac [path to app] [--ad-hoc]
// the helper first, then the setup tool, then the app around them; then it checks the result and
// runs the signed setup tool. It uses the Developer ID of $APPLE_TEAM_ID in the login keychain
// ($APPLE_SIGNING_IDENTITY names one when there are several). `--ad-hoc` signs with no certificate,
// to try the steps out. See docs/mac-release.md.
import { Glob } from 'bun'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { channels } from '../release/channel.ts'
import { need, root, run } from './build.ts'

const channel = channels[process.env.LEARNER_CHANNEL === 'rc' ? 'rc' : 'release']
export const builtApp = join(root, `apps/web/src-tauri/target/release/bundle/macos/${channel.name}.app`)
const here = import.meta.dirname
export const rights = { setup: join(here, 'setup.entitlements'), microphone: join(here, 'microphone.entitlements') }

/** The fingerprint of the team's Developer ID certificate, from `security find-identity`. `named` picks one of several. */
export function pickIdentity(listed: string, team: string, named?: string) {
  const found = listed
    .split('\n')
    .filter((line) => line.includes('"Developer ID Application: ') && line.includes(`(${team})"`) && (!named || line.includes(named)))
    .map((line) => line.trim().split(' ')[1]!)
  if (!found.length) throw new Error(`No Developer ID Application certificate for team ${team} in the keychain.`)
  return found[0]!
}
const identity = () =>
  pickIdentity(run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']), need('APPLE_TEAM_ID'), process.env.APPLE_SIGNING_IDENTITY)

type Signing = { adHoc?: boolean; hardened?: boolean; entitlements?: string }
export function sign(path: string, { adHoc = false, hardened = false, entitlements }: Signing = {}) {
  run('/usr/bin/codesign', [
    '--force',
    ...(adHoc ? ['--sign', '-'] : ['--timestamp', '--sign', identity()]),
    ...(hardened ? ['--options', 'runtime'] : []),
    ...(entitlements ? ['--entitlements', entitlements] : []),
    path,
  ])
}

/** Fails unless `path` has the team's Developer ID, a timestamp and, for programs, the hardened runtime. */
export function checkSignature(path: string, hardened = true) {
  run('/usr/bin/codesign', ['--verify', '--strict', path])
  // It answers on the error output.
  const details = Bun.spawnSync(['/usr/bin/codesign', '-dvv', path]).stderr.toString()
  for (const wanted of ['Authority=Developer ID Application: ', `TeamIdentifier=${need('APPLE_TEAM_ID')}`, 'Timestamp=', ...(hardened ? ['(runtime)'] : [])])
    if (!details.includes(wanted)) throw new Error(`${path} has no ${wanted}\n${details}`)
}

/** Every Mach-O file in the app, the deepest first. */
export function programs(app: string) {
  const magic = new Set(['cffaedfe', 'cafebabe', 'cafebabf'])
  const first = (path: string) => {
    const bytes = Buffer.alloc(4), file = openSync(path, 'r')
    try { readSync(file, bytes, 0, 4, 0) } finally { closeSync(file) }
    return bytes.toString('hex')
  }
  return [...new Glob('**/*').scanSync({ cwd: app, dot: true })]
    .map((name) => join(app, name))
    .filter((path) => statSync(path).isFile() && magic.has(first(path)))
    .sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b))
}

/** The program a bundle starts, from its Info.plist. */
export function executable(bundle: string) {
  const name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(join(bundle, 'Contents/Info.plist'), 'utf8'))?.[1]
  if (!name) throw new Error(`${bundle} does not say which program it starts.`)
  return join(bundle, 'Contents/MacOS', name)
}

/**
 * What to sign, in order: a signature seals everything below it, so the helper comes first, then
 * the setup tool, then the app. A bundle's own program is signed with its bundle.
 */
export function order(app: string, found = programs(app)): { path: string; entitlements?: string }[] {
  const helper = join(app, 'Contents/Helpers/LearnerNative.app')
  const setup = join(app, 'Contents/MacOS/learner-setup')
  if (!found.includes(setup)) throw new Error('The app has no setup tool in it.')
  if (!found.some((path) => path.startsWith(helper + '/'))) throw new Error('The app has no helper in it.')
  const own = new Set([executable(app), executable(helper), setup])
  const loose = found.filter((path) => !own.has(path))
  return [
    ...loose.filter((path) => path.startsWith(helper + '/')).map((path) => ({ path })),
    { path: helper, entitlements: rights.microphone },
    { path: setup, entitlements: rights.setup },
    ...loose.filter((path) => !path.startsWith(helper + '/')).map((path) => ({ path })),
    { path: app, entitlements: rights.microphone },
  ]
}

/** Signs `app` from the inside out and checks it. `adHoc` signs with no certificate, to try a release out. */
export function signApp(app = builtApp, { adHoc = false } = {}) {
  for (const { path, entitlements } of order(app)) sign(path, { adHoc, hardened: true, entitlements })
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  if (!adHoc) for (const path of programs(app)) checkSignature(path)
  // A signed setup tool that the hardened runtime stops fails here and not on someone's Mac.
  run(join(app, 'Contents/MacOS/learner-setup'), ['--help'], { PATH: '/usr/bin:/bin' })
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const path = args.find((text) => !text.startsWith('--'))
  if (args.some((text) => text.startsWith('--') && text !== '--ad-hoc')) throw new Error('Use `[path to app] [--ad-hoc]`.')
  if (process.platform !== 'darwin') throw new Error('The app is signed on a Mac.')
  signApp(path ? resolve(path) : builtApp, { adHoc: args.includes('--ad-hoc') })
  console.log(`Signed ${path ?? builtApp}`)
}
