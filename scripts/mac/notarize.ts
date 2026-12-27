// Sends a signed disk image to Apple's notary service and attaches its answer:
//   bun run notarize:mac <disk image>
// The owner runs this. It uses the keychain profile named by $LEARNER_NOTARY_PROFILE, which the
// owner makes once, and stops without it. See docs/mac-release.md.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { need, run } from './build.ts'
import { checkSignature } from './sign.ts'

const xcrun = '/usr/bin/xcrun'

/** Sends `file` to Apple, waits, and fastens the answer to `target`: an app is sent as a zip, the answer goes on the app. */
export function notarize(file: string, target = file) {
  const profile = need('LEARNER_NOTARY_PROFILE')
  const answer = JSON.parse(run(xcrun, ['notarytool', 'submit', file, '--wait', '--output-format', 'json', '--keychain-profile', profile])) as { status: string; id: string }
  if (answer.status !== 'Accepted')
    throw new Error(`Apple did not accept it: ${answer.status}. See: xcrun notarytool log ${answer.id} --keychain-profile "$LEARNER_NOTARY_PROFILE"`)
  run(xcrun, ['stapler', 'staple', target])
  run(xcrun, ['stapler', 'validate', target])
}

if (import.meta.main) {
  const image = process.argv[2] && resolve(process.argv[2])
  if (!image || !existsSync(image)) throw new Error('Give the signed disk image: bun run notarize:mac <disk image>')
  if (process.platform !== 'darwin') throw new Error('Apple’s notary tool runs on a Mac.')
  checkSignature(image, false)
  // Asks Apple for past submissions, which uploads nothing.
  try {
    run(xcrun, ['notarytool', 'history', '--keychain-profile', need('LEARNER_NOTARY_PROFILE')])
  } catch {
    throw new Error(
      'The disk image is signed but not notarized: the keychain profile in $LEARNER_NOTARY_PROFILE is missing or not accepted.\n' +
        'Make it once with:\n  xcrun notarytool store-credentials "$LEARNER_NOTARY_PROFILE" --team-id "$APPLE_TEAM_ID"',
    )
  }
  notarize(image)
  run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', image])
  console.log(`Notarized ${image}`)
}
