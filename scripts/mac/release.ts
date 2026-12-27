// bun run release:mac <run> [--rc] [--dry-run]
//
// Takes the disk image that GitHub built in <run>, takes the app out of it, signs and notarizes it with the certificate on this
// Mac, and leaves its disk image in .deploy/mac. Nothing is uploaded. Without `--rc` it refuses a
// release candidate's run, so a candidate cannot become a release by mistake. `--dry-run` signs
// with no certificate and skips Apple, to try the steps out. See docs/mac-release.md.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { channels } from '../release/channel.ts'
import { checkBuild, commitFile, root, run, signedImage, type Channel, type Run } from './build.ts'
import { notarize } from './notarize.ts'
import { leaks } from './privacy.ts'
import { sign, signApp } from './sign.ts'

export function options(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { rc: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false } },
  })
  const [id = '', ...more] = positionals
  if (!/^\d+$/.test(id) || more.length) throw new Error('Give the number of one run, with --rc for a release candidate.')
  return { id, channel: (values.rc ? 'rc' : 'release') as Channel, dryRun: values['dry-run'] }
}

function main() {
  const { id, channel, dryRun: adHoc } = options(process.argv.slice(2))
  if (process.platform !== 'darwin') throw new Error('A release is signed on the owner’s Mac.')
  const { name, artifact } = channels[channel]
  const say = (text: string) => console.log(`• ${text}`)
  const work = mkdtempSync(join(tmpdir(), 'learner-release-'))
  try {
    say(`Downloading the app from run ${id}`)
    const found = JSON.parse(run('gh', ['run', 'view', id, '--json', 'headSha,conclusion,workflowName'])) as Run
    run('gh', ['run', 'download', id, '--name', artifact, '--dir', work])
    const manifest = checkBuild(found, work, channel)
    run('git', ['fetch', '--quiet', 'origin', manifest.commit])
    // Read from git and not from the download.
    const { version } = JSON.parse(run('git', ['show', `${manifest.commit}:package.json`])) as { version: string }
    if (manifest.version !== version) throw new Error('The app and its source differ in version.')

    say(`Signing ${version}`)
    const app = join(work, 'app', name + '.app')
    const mount = join(work, 'built')
    run('/usr/bin/hdiutil', ['attach', join(work, manifest.file), '-nobrowse', '-readonly', '-mountpoint', mount])
    try {
      run('/usr/bin/ditto', [join(mount, name + '.app'), app])
    } finally {
      run('/usr/bin/hdiutil', ['detach', mount, '-force', '-quiet'])
    }
    const personal = leaks(app)
    if (personal.length) throw new Error(`Personal details in the app:\n${personal.join('\n')}`)
    // Under the signature, so `rc:refresh` can tell which commit is installed.
    writeFileSync(join(app, commitFile), manifest.commit + '\n')
    signApp(app, { adHoc })

    if (!adHoc) {
      say('Waiting for Apple. This can take a few minutes')
      const zip = join(work, 'notarize.zip')
      run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip])
      notarize(zip, app)
    }

    say('Making the disk image')
    const image = join(work, 'app.dmg')
    const contents = join(work, 'image')
    mkdirSync(contents)
    run('/usr/bin/ditto', [app, join(contents, basename(app))])
    symlinkSync('/Applications', join(contents, 'Applications'))
    // Plain hdiutil: Tauri's own step drives Finder windows to arrange the icons.
    run('/usr/bin/hdiutil', ['create', '-volname', name, '-srcfolder', contents, '-format', 'UDZO', '-quiet', image])
    sign(image, { adHoc })
    if (!adHoc) notarize(image)

    const kept = join(root, signedImage(channel, version, manifest.commit))
    mkdirSync(dirname(kept), { recursive: true })
    copyFileSync(image, kept)
    say(`${name} ${version} is ready${adHoc ? ', signed with no certificate and not notarized' : ''}. Nothing was uploaded.\n${kept}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) main()
