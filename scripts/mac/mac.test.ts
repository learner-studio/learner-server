// The Mac release commands, as far as they run without a Mac: what is signed in which order, what
// is refused, and the privacy check on a made-up app. Signing and Apple's answer need the Mac.
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { channels } from '../release/channel.ts'
import { checkBuild, commitFile, need, signedImage, workflowName } from './build.ts'
import { leaks } from './privacy.ts'
import { checkDataFolder, checkKeyService, hookFile, installedCommit, options, plan } from './rc-refresh.ts'
import { checkTag, options as releaseOptions, withChecksum } from './release.ts'
import { order, pickIdentity, programs, rights } from './sign.ts'

const folder = mkdtempSync(join(tmpdir(), 'learner-mac-test-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const put = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}
const plist = (program: string) => `<plist><dict>\n<key>CFBundleExecutable</key>\n\t<string>${program}</string>\n</dict></plist>`
const machO = Buffer.from('cffaedfe0c000001', 'hex')

/** A folder shaped like the app: the window, the setup tool, the helper with a library, and a text file. */
function madeUpApp() {
  const app = join(mkdtempSync(join(folder, 'app-')), 'Learner RC.app')
  const helper = join(app, 'Contents/Helpers/LearnerNative.app')
  put(join(app, 'Contents/Info.plist'), plist('learner-desktop'))
  put(join(app, 'Contents/MacOS/learner-desktop'), machO)
  put(join(app, 'Contents/MacOS/learner-setup'), machO)
  put(join(app, 'Contents/Frameworks/libextra.dylib'), machO)
  put(join(app, 'Contents/Resources/notes.txt'), 'studio.learner.desktop.rc')
  put(join(helper, 'Contents/Info.plist'), plist('learner-native'))
  put(join(helper, 'Contents/MacOS/learner-native'), machO)
  put(join(helper, 'Contents/Frameworks/libvoice.dylib'), Buffer.from('cafebabe00000002', 'hex'))
  return { app, helper }
}

describe('signing', () => {
  test('goes from the inside out: the helper, then the setup tool, then the app', () => {
    const { app, helper } = madeUpApp()
    expect(programs(app).map((path) => path.slice(app.length + 1))).toEqual([
      'Contents/Helpers/LearnerNative.app/Contents/Frameworks/libvoice.dylib',
      'Contents/Helpers/LearnerNative.app/Contents/MacOS/learner-native',
      'Contents/Frameworks/libextra.dylib',
      'Contents/MacOS/learner-desktop',
      'Contents/MacOS/learner-setup',
    ])
    // Each bundle's own program is signed with the bundle, and only the setup tool may make JIT memory.
    expect(order(app)).toEqual([
      { path: join(helper, 'Contents/Frameworks/libvoice.dylib') },
      { path: helper, entitlements: rights.microphone },
      { path: join(app, 'Contents/MacOS/learner-setup'), entitlements: rights.setup },
      { path: join(app, 'Contents/Frameworks/libextra.dylib') },
      { path: app, entitlements: rights.microphone },
    ])
    rmSync(helper, { recursive: true })
    expect(() => order(app)).toThrow('no helper')
    rmSync(join(app, 'Contents/MacOS/learner-setup'))
    expect(() => order(app)).toThrow('no setup tool')
  })

  test('uses the team’s Developer ID and nothing private from the repository', () => {
    const listed = [
      '  1) AAAA1111 "Apple Development: Made Up (TEAMOTHER1)"',
      '  2) BBBB2222 "Developer ID Application: Made Up (TEAMOTHER1)"',
      '  3) CCCC3333 "Developer ID Application: Made Up Studio (TEAMMADEUP)"',
      '  4) DDDD4444 "Developer ID Application: Second Name (TEAMMADEUP)"',
      '     4 valid identities found',
    ].join('\n')
    expect(pickIdentity(listed, 'TEAMMADEUP')).toBe('CCCC3333')
    expect(pickIdentity(listed, 'TEAMMADEUP', 'Second Name')).toBe('DDDD4444')
    expect(() => pickIdentity(listed, 'TEAMABSENT')).toThrow('No Developer ID Application certificate for team TEAMABSENT')
    expect(need('APPLE_TEAM_ID', { APPLE_TEAM_ID: 'TEAMMADEUP' })).toBe('TEAMMADEUP')
    expect(() => need('LEARNER_NOTARY_PROFILE', {})).toThrow('Set LEARNER_NOTARY_PROFILE first')
  })
})

describe('the privacy check', () => {
  test('finds the builder’s details in any file, and allows the bundle identifiers', () => {
    const { app } = madeUpApp()
    const wanted: [string, string][] = [['the home folder', '/Users/madeupperson'], ['the surname', 'studio']]
    // "studio" is only there inside the candidate's identifier.
    expect(leaks(app, wanted)).toEqual([])
    put(join(app, 'Contents/Resources/notes.txt'), 'built in /Users/MadeUpPerson/work')
    put(join(app, 'Contents/MacOS/learner-setup'), Buffer.concat([machO, Buffer.from('/Users/madeupperson', 'utf16le')]))
    expect(leaks(app, wanted).toSorted()).toEqual([
      'the home folder in Contents/MacOS/learner-setup at 8',
      'the home folder in Contents/Resources/notes.txt at 9',
    ])
    // The certificate names its owner in every signature.
    put(join(app, 'Contents/Resources/notes.txt'), 'Developer ID Application: Madeupperson Learner (TEAMMADEUP)')
    rmSync(join(app, 'Contents/MacOS/learner-setup'))
    expect(leaks(app, [['the surname', 'madeupperson']])).toEqual([])
  })
})

describe('the app from GitHub', () => {
  test('must be the one its run built, for the channel that was asked for', () => {
    const place = mkdtempSync(join(folder, 'build-'))
    writeFileSync(join(place, 'app.zip'), 'synthetic app')
    const sha256 = createHash('sha256').update('synthetic app').digest('hex')
    const manifest = { commit: 'c1', version: '1.0.1', file: 'app.zip', sha256, channel: 'rc' }
    const check = (change: object, found = {}, channel: 'rc' | 'release' = 'rc') => {
      writeFileSync(join(place, 'manifest.json'), JSON.stringify({ ...manifest, ...change }))
      return () => checkBuild({ headSha: 'c1', conclusion: 'success', workflowName: 'rc', ...found }, place, channel, 'rc')
    }
    expect(check({})()).toEqual(manifest)
    expect(check({ commit: 'c2' })).toThrow('another commit')
    expect(check({ sha256: 'f'.repeat(64) })).toThrow('checksum')
    expect(check({ file: '../app.zip' })).toThrow('strange')
    expect(check({}, { conclusion: 'failure' })).toThrow('successful')
    expect(check({}, { workflowName: 'ci' })).toThrow('successful')
    // A release candidate can only be asked for by name, so none is ever signed as the release.
    expect(check({}, {}, 'release')).toThrow('built the rc')
    expect(check({ channel: undefined })).toThrow('built the release')
    expect(workflowName('rc', 'on: push\nname: "Release candidate"\njobs:\n  app:\n    name: app\n')).toBe('Release candidate')
    expect(workflowName('rc', 'on: push\n')).toBe('.github/workflows/rc.yml')
  })

  test('is signed from one run, as the release unless --rc says otherwise', () => {
    expect(releaseOptions(['123'])).toEqual({ id: '123', channel: 'release', dryRun: false, publish: false })
    expect(releaseOptions(['123', '--rc', '--dry-run'])).toEqual({ id: '123', channel: 'rc', dryRun: true, publish: false })
    expect(releaseOptions(['123', '--publish']).publish).toBe(true)
    for (const other of ['--rc', '--dry-run']) expect(() => releaseOptions(['123', '--publish', other])).toThrow('Only a signed release')
    expect(() => releaseOptions(['--rc'])).toThrow('number of one run')
    expect(() => releaseOptions(['123', '456'])).toThrow('number of one run')
    expect(() => releaseOptions(['123', '--notes'])).toThrow('--notes')
  })

  test('is published only on the commit of the Release’s tag, under the name SHA256SUMS then lists once', () => {
    const [built, other] = ['a'.repeat(40), 'b'.repeat(40)]
    expect(() => checkTag('v1.0.1', built, built)).not.toThrow()
    expect(() => checkTag('v1.0.1', other, built)).toThrow('v1.0.1 is on bbbbbbb, but the app was built from aaaaaaa')

    // A release's manifest says so, or says nothing; a candidate's is refused.
    const place = mkdtempSync(join(folder, 'release-'))
    writeFileSync(join(place, 'app.zip'), 'synthetic app')
    const manifest = { commit: built, version: '1.0.1', file: 'app.zip', sha256: createHash('sha256').update('synthetic app').digest('hex'), channel: 'release' }
    writeFileSync(join(place, 'manifest.json'), JSON.stringify(manifest))
    expect(checkBuild({ headSha: built, conclusion: 'success', workflowName: 'release' }, place, 'release', 'release')).toEqual(manifest)

    const image = 'Learner-1.0.1-arm64.dmg'
    expect(signedImage('release', '1.0.1', built)).toBe(`.deploy/mac/${image}`)
    expect(signedImage('rc', '1.0.1', built)).toBe('.deploy/mac/Learner-RC-1.0.1-aaaaaaa.dmg')
    const sums = `${'1'.repeat(64)}  learner-server-linux-x64.tar.gz\n${'2'.repeat(64)}  Learner-1.0.1-arm64.deb\n`
    const added = withChecksum(sums, image, '3'.repeat(64))
    expect(added).toBe(`${sums}${'3'.repeat(64)}  ${image}\n`)
    // A second signing replaces the line; the other files keep theirs, also from a file with no last line break.
    expect(withChecksum(added, image, '4'.repeat(64))).toBe(`${sums}${'4'.repeat(64)}  ${image}\n`)
    expect(withChecksum(added.trimEnd().replace(`  ${image}`, ` *${image}`), image, '4'.repeat(64))).toBe(`${sums}${'4'.repeat(64)}  ${image}\n`)
  })
})

describe('refreshing the release candidate', () => {
  test('takes only its own options', () => {
    expect(options([])).toEqual({ empty: false, install: true, help: false })
    expect(options(['--empty']).empty).toBe(true)
    expect(options(['--no-install']).install).toBe(false)
    expect(options(['--help']).help).toBe(true)
    expect(() => options(['--empty', '--no-install'])).toThrow('not both')
    expect(() => options(['--force'])).toThrow('--force')
    expect(() => options(['123'])).toThrow()
  })

  test('builds only the newest main, and only when it is not installed yet', () => {
    const [main, older] = ['a'.repeat(40), 'b'.repeat(40)]
    expect(() => plan({ head: older, main, installed: main, empty: false })).toThrow('origin/main')
    expect(plan({ head: main, main, installed: null, empty: false })).toBe('build')
    expect(plan({ head: main, main, installed: older, empty: true })).toBe('build')
    expect(plan({ head: main, main, installed: main, empty: false })).toBe('nothing')
    expect(plan({ head: main, main, installed: main, empty: true })).toBe('empty')
  })

  test('reads the commit from the app, and an app without one is unknown', () => {
    const app = mkdtempSync(join(folder, 'installed-'))
    expect(installedCommit(app)).toBe(null)
    put(join(app, commitFile), 'c'.repeat(40) + '\n')
    expect(installedCommit(app)).toBe('c'.repeat(40))
    writeFileSync(join(app, commitFile), 'half')
    expect(installedCommit(app)).toBe(null)
  })

  test('empties the candidate’s own folder, key-store entries and hook file and no other', () => {
    const { release, rc } = channels
    expect(rc.name).not.toBe(release.name)
    expect(rc.identifier).toBe(release.identifier + '.rc')
    const home = realpathSync(mkdtempSync(join(folder, 'home-')))
    const support = join(home, 'Library/Application Support')
    const own = join(home, rc.dataFolder)
    const real = join(home, release.dataFolder)
    expect([own, real]).toEqual([join(support, 'Learner RC'), join(support, 'Learner')])
    mkdirSync(real, { recursive: true })
    // Nothing there yet is fine.
    expect(checkDataFolder(own, home)).toBe(own)
    for (const other of [real, support, join(own, 'local'), `${own}/../${release.name}`, `${own}/`, ''])
      expect(() => checkDataFolder(other, home)).toThrow('Only')
    // A link could lead to the files of the app in daily use.
    symlinkSync(real, own)
    expect(() => checkDataFolder(own, home)).toThrow('link')
    rmSync(own)
    mkdirSync(own)
    expect(checkDataFolder(own, home)).toBe(own)

    expect(rc.keyServices).toEqual(['learner-server-rc', 'learner-server-pairing-rc'])
    for (const service of rc.keyServices) expect(checkKeyService(service)).toBe(service)
    for (const other of [...release.keyServices, 'learner-server-rc ', '']) expect(() => checkKeyService(other)).toThrow('Only')
    // Dev's is learning-hook.json.
    expect(hookFile).toBe('.claude/learning-hook-rc.json')
  })
})
