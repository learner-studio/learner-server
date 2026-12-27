// Copies the app (Learner.app, or the release candidate's Learner RC.app) out of a .dmg on a Mac, launches it and pairs it with a stand-in server:
// tauri-driver does not run on macOS, so nothing here clicks in the window. The pairing starts from a saved
// "waiting for approval" step, which the app resumes at launch, so the key goes into the
// Keychain and comes back out by the app's own code.
//
//   bun apps/web/src-tauri/scripts/smoke-mac.ts <Learner.dmg> <output folder>
//
// For a throwaway machine (CI): it uses the user's real Application Support and Keychain.
import { $ } from 'bun'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [dmg, out] = process.argv.slice(2).map((p) => resolve(p))
if (!dmg || !out) throw new Error('usage: smoke-mac.ts <Learner.dmg> <output folder>')
// The image names the app, and the app's name is that of its files and of its LaunchAgent.
const work = mkdtempSync(join(tmpdir(), 'learner-smoke-'))
await $`hdiutil attach ${dmg} -nobrowse -readonly -mountpoint ${join(work, 'dmg')}`.quiet()
const NAME = readdirSync(join(work, 'dmg')).find((f) => f.endsWith('.app'))?.slice(0, -4)
if (!NAME) throw new Error(`no app in ${dmg}`)
const FILES = join(homedir(), 'Library/Application Support', NAME)
const AGENT = join(homedir(), 'Library/LaunchAgents', `${NAME}.plist`)
const ID = `smoke-${process.pid}`
const KEY = `stand-in-key-${process.pid}`
mkdirSync(out, { recursive: true })
if (existsSync(FILES)) throw new Error(`${FILES} exists: this needs a throwaway machine`)

const must = (ok: unknown, what: string) => {
  if (!ok) throw new Error(what)
}
const until = async (what: string, ok: () => boolean) => {
  for (const end = Date.now() + 60_000; Date.now() < end; await Bun.sleep(200)) if (ok()) return
  throw new Error(`not within 60 s: ${what}`)
}

const beats: { platform?: string; appVersion?: string }[] = []
let confirmed = false
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/api/health') return Response.json({ product: 'learner-server', contract: 1 })
    if (path === '/api/auth/device/token') return Response.json({ access_token: 'stand-in-session', token_type: 'Bearer' })
    const session = req.headers.get('authorization') === 'Bearer stand-in-session'
    if (path === '/rpc/exchangeDeviceSession' && session) return Response.json({ data: { apiKey: KEY } })
    if (path === '/rpc/confirmDeviceKey' && session) return (confirmed = true), Response.json({ data: { ok: true } })
    if (req.headers.get('x-api-key') !== KEY) return Response.json({ message: 'no key' }, { status: 401 })
    if (path === '/rpc/recordAppHeartbeat') {
      const { data } = (await req.json()) as { data: { appVersion: string; detail: { platform: string } } }
      beats.push({ platform: data.detail.platform, appVersion: data.appVersion })
      return Response.json({ data: { endpointsVersion: 'v1' } })
    }
    return Response.json({ data: {} })
  },
})

const app = join(work, `${NAME}.app`)
const bin = join(app, 'Contents/MacOS/learner-desktop')
const launch = () =>
  Bun.spawn([bin], {
    env: { ...process.env, LEARNER_TEST_MODE: '1' },
    stdout: Bun.file(join(out, 'app.out.log')),
    stderr: Bun.file(join(out, 'app.err.log')),
  })

let running: ReturnType<typeof launch> | undefined
try {
  await $`cp -R ${join(work, 'dmg', `${NAME}.app`)} ${work}`
  await $`hdiutil detach ${join(work, 'dmg')}`.quiet()
  await $`codesign --verify --deep --strict ${app}`
  await $`${join(app, 'Contents/MacOS/learner-setup')} --help`.quiet()
  // Without these texts macOS kills the helper when it asks for the microphone, speech recognition or Bluetooth.
  for (const what of ['Microphone', 'SpeechRecognition', 'BluetoothAlways'])
    await $`plutil -extract NS${what}UsageDescription raw ${join(app, 'Contents/Info.plist')}`.quiet()
  const helper = join(app, 'Contents/Helpers/LearnerNative.app/Contents/MacOS/learner-native')
  const said = await $`echo ${'{"cmd":"quit"}'} | ${helper} helper`.env({ ...process.env, LEARNER_DATA_DIR: join(work, 'helper') }).text()
  must(said.includes('"event":"ready"'), `the macOS helper said ${said}`)
  console.log('PASS the disk image holds a sealed app; its setup tool and its macOS helper run')

  mkdirSync(FILES, { recursive: true })
  writeFileSync(
    join(FILES, 'pairing-progress.json'),
    JSON.stringify({
      step: 'waiting',
      apiUrl: `http://127.0.0.1:${server.port}`,
      clientId: ID,
      deviceCode: 'stand-in',
      userCode: 'STANDIN1',
      verificationUri: `http://127.0.0.1:${server.port}/device`,
      verificationUriComplete: null,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      interval: 1,
    }),
  )
  running = launch()
  await until('a heartbeat with the paired key', () => beats.length > 0 && confirmed)
  must(beats[0]!.platform === 'macos' && beats[0]!.appVersion?.startsWith('macos-'), `heartbeat says ${JSON.stringify(beats[0])}`)
  must(existsSync(join(FILES, 'pairing.json')), `no pairing.json in ${FILES}`)
  console.log(`PASS the app pairs, keeps its files in Application Support/${NAME} and beats as macos`)

  const second = launch()
  must((await second.exited) === 0, `a second copy exited ${second.exitCode}, not 0`)
  console.log('PASS a second copy ends and leaves the first running')

  // A Keychain prompt nobody can answer would hang here: the time limit makes it a failure.
  const read = Bun.spawn([bin, 'key', ID], { stdout: 'pipe', timeout: 20_000 })
  must((await new Response(read.stdout).text()).trim() === KEY, 'learner-desktop key does not read the Keychain')
  console.log('PASS learner-desktop key reads the key from the Keychain, without a prompt')

  running.kill('SIGKILL')
  await running.exited
  const before = beats.length
  running = launch()
  await until('a heartbeat after a kill and relaunch', () => beats.length > before)
  await Bun.sleep(3000)
  must(running.exitCode === null, 'the app went down')
  await $`screencapture -x ${join(out, 'screen.png')}`.nothrow()
  console.log('PASS killed and relaunched, it is still paired')

  // The one thing clicked: the tray's "Open at login", then launchd starts the app from what it wrote.
  // A real mouse click: the tray builds its menu on one, not on an accessibility press.
  const open = `ObjC.import('CoreGraphics')
    const item = Application('System Events').processes.byName('learner-desktop').menuBars[1].menuBarItems[0]
    const [[x, y], [w, h]] = [item.position(), item.size()]
    for (const type of [1, 2]) {
      $.CGEventPost(0, $.CGEventCreateMouseEvent($(), type, { x: x + w / 2, y: y + h / 2 }, 0))
      delay(0.1)
    }`
  // Second in the menu: Open Learner, Open at login, Quit.
  const choose = 'tell application "System Events"\nkey code 125\nkey code 125\nkey code 36\nend tell'
  const script = async (what: string, ...args: string[]) => {
    const run = Bun.spawn(['osascript', ...args], { stdout: 'inherit', stderr: 'inherit', timeout: 30_000 })
    must((await run.exited) === 0, `could not ${what}`)
  }
  await script('click the tray icon', '-l', 'JavaScript', '-e', open)
  await Bun.sleep(1000)
  await $`screencapture -x ${join(out, 'menu.png')}`.nothrow()
  await script('choose "Open at login"', '-e', choose)
  await until('a LaunchAgent for the app', () => existsSync(AGENT))
  must((await Bun.file(AGENT).text()).includes(bin), `${AGENT} does not start ${bin}`)
  running.kill('SIGKILL')
  await running.exited
  const atLogin = beats.length
  await $`launchctl bootstrap gui/${process.getuid!()} ${AGENT}`
  await until('a heartbeat from the app launchd started', () => beats.length > atLogin)
  console.log('PASS "Open at login" writes a LaunchAgent, and launchd starts the paired app from it')
} finally {
  running?.kill('SIGKILL')
  if (existsSync(AGENT)) await $`launchctl bootout gui/${process.getuid!()} ${AGENT}`.quiet().nothrow()
  server.stop(true)
}
