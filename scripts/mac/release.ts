// bun run release:mac <run> [--publish] [--rc] [--dry-run]
//
// Takes the app that GitHub built in <run>, signs and notarizes it with the certificate on this Mac, and leaves its
// disk image in .deploy/mac. `--publish` then adds that disk image to the GitHub Release of its version and lists it
// in the Release's SHA256SUMS; without it nothing is uploaded. Without `--rc` it refuses a release candidate's run,
// so a candidate cannot become a release by mistake. `--dry-run` signs with no certificate and skips Apple, to try
// the steps out. See docs/mac-release.md.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { channels } from '../release/channel.ts'
import { checkBuild, commitFile, root, run, sha256, signedImage, type Channel, type Run } from './build.ts'
import { notarize } from './notarize.ts'
import { leaks } from './privacy.ts'
import { sign, signApp } from './sign.ts'

export function options(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { rc: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, publish: { type: 'boolean', default: false } },
  })
  const [id = '', ...more] = positionals
  if (!/^\d+$/.test(id) || more.length) throw new Error('Give the number of one run, with --rc for a release candidate.')
  if (values.publish && (values.rc || values['dry-run'])) throw new Error('Only a signed release is published: --publish goes with neither --rc nor --dry-run.')
  return { id, channel: (values.rc ? 'rc' : 'release') as Channel, dryRun: values['dry-run'], publish: values.publish }
}

/** Throws unless the Release's tag is on the commit the app was built from: what is published is what was tagged. */
export function checkTag(tag: string, tagCommit: string, appCommit: string) {
  if (tagCommit !== appCommit) throw new Error(`${tag} is on ${tagCommit.slice(0, 7)}, but the app was built from ${appCommit.slice(0, 7)}. Nothing was published.`)
}

/** SHA256SUMS with the one line of `file`, added or replaced, as `sha256sum` writes it. */
export function withChecksum(sums: string, file: string, hash: string) {
  const others = sums.split('\n').filter((line) => line.trim() && line.trim().split(/\s+\*?/)[1] !== file)
  return [...others, `${hash}  ${file}`].join('\n') + '\n'
}

function main() {
  const { id, channel, dryRun: adHoc, publish } = options(process.argv.slice(2))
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
    const tag = `v${version}`
    if (publish) {
      // Before the long steps. The first fails when there is no such Release yet.
      run('gh', ['release', 'view', tag, '--json', 'tagName'])
      checkTag(tag, run('gh', ['api', `repos/{owner}/{repo}/commits/tags/${tag}`, '--jq', '.sha']), manifest.commit)
    }

    say(`Signing ${version}`)
    const app = join(work, 'app', name + '.app')
    // The workflow zips the app with `ditto -c -k --keepParent`, so the zip's one top entry is the app.
    run('/usr/bin/ditto', ['-x', '-k', join(work, manifest.file), join(work, 'app')])
    if (!existsSync(app)) throw new Error(`The download holds no ${name}.app.`)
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
    if (publish) {
      say(`Adding ${basename(kept)} to the Release ${tag}`)
      // The image first: a second try replaces both, and SHA256SUMS never lists a file that is not there.
      run('gh', ['release', 'upload', tag, kept, '--clobber'])
      run('gh', ['release', 'download', tag, '--pattern', 'SHA256SUMS', '--dir', work])
      const sums = join(work, 'SHA256SUMS')
      writeFileSync(sums, withChecksum(readFileSync(sums, 'utf8'), basename(kept), sha256(kept)))
      run('gh', ['release', 'upload', tag, sums, '--clobber'])
    }
    say(`${name} ${version} is ready${adHoc ? ', signed with no certificate and not notarized' : ''}. ${publish ? `It is in the Release ${tag}.` : 'Nothing was uploaded.'}\n${kept}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) main()
