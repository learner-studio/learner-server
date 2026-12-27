// Finds personal details of whoever built the app inside it:
//   bun scripts/mac/privacy.ts [path to app]
// The certificate names its owner in every signature, and the bundle identifiers are public, so
// those may appear. Nothing here is printed except which kind of detail was found and where.
import { Glob } from 'bun'
import { readFileSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { channels } from '../release/channel.ts'
import { root } from './build.ts'
import { builtApp } from './sign.ts'

const certificate = 'developer id application: '
const output = (...command: string[]) => {
  try { return Bun.spawnSync(command).stdout.toString().trim() } catch { return '' }
}

/** What would name the builder, as [what, text]. */
export function details(): [string, string][] {
  // GitHub's builder is nobody, and its account is named by an ordinary word.
  if (process.env.GITHUB_ACTIONS) return [['the home folder', homedir()]]
  // Only macOS knows a full name.
  const fullName = process.platform === 'darwin' ? output('/usr/bin/id', '-F') : ''
  const found: Record<string, string | undefined> = {
    'the home folder': homedir(),
    'the account name': userInfo().username,
    'the full name': fullName,
    'the surname': fullName.split(' ').at(-1),
    'the email address': output('git', 'config', 'user.email'),
    'the project folder': basename(dirname(root)),
  }
  // A short word would match by chance, and prove nothing.
  return Object.entries(found).filter((entry): entry is [string, string] => (entry[1]?.length ?? 0) > 4)
}

/** Every detail found in `app`, as "what in which file at which offset". */
export function leaks(app = builtApp, wanted = details()) {
  const allowed = Object.values(channels).map(({ identifier }) => identifier)
  const found: string[] = []
  for (const name of new Glob('**/*').scanSync({ cwd: app, dot: true })) {
    if (!statSync(join(app, name)).isFile()) continue
    // Lower case without moving a byte.
    const bytes = readFileSync(join(app, name))
    for (let at = 0; at < bytes.length; at++) if (bytes[at]! >= 65 && bytes[at]! <= 90) bytes[at]! += 32
    for (const [what, text] of wanted)
      for (const encoding of ['utf8', 'utf16le'] as const) {
        const sought = Buffer.from(text.toLowerCase(), encoding)
        for (let at = bytes.indexOf(sought); at !== -1; at = bytes.indexOf(sought, at + 1)) {
          const isAllowed = allowed.some((address) => {
            const text = Buffer.from(address.toLowerCase(), encoding)
            return bytes.subarray(Math.max(0, at - text.length), at + text.length).includes(text)
          })
          const inCertificate = bytes.subarray(Math.max(0, at - 400), at).includes(certificate)
          if (!isAllowed && !inCertificate) found.push(`${what} in ${name} at ${at}`)
        }
      }
  }
  return found
}

if (import.meta.main) {
  const found = leaks(process.argv[2] ? resolve(process.argv[2]) : builtApp)
  if (found.length) throw new Error(`Personal details in the app:\n${found.join('\n')}`)
  console.log(`None of these are in the app: ${details().map(([what]) => what).join(', ')}.`)
}
