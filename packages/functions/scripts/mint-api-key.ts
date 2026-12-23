import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { createDatabase } from '@learner/core/db/handle.js'
import { CI_MINT_EMAIL, CLIENT_ID_PATTERN, createAuth, deviceEmail } from '../src/auth.js'
import { loadConfig } from '../src/config.js'
import { mintMachineKey } from '../src/devices.js'

/**
 * Mint a machine API key and write it to a mode-600 env file as
 * `LEARNER_API_KEY=…`. The key is never printed.
 *   bun --env-file=/etc/learner/db.env --env-file=/etc/learner/learner.env \
 *     packages/functions/scripts/mint-api-key.ts <email> [--out /etc/learner/agent-key.env] [--force]
 * for an existing user, or an admin (LEARNER_ADMIN_EMAILS), who is created when absent: a new server has no users.
 * On a server installed from the release, the same command is `/opt/learner/current/install mint-api-key ...`.
 *   ... --device <clientId> [--out /etc/learner/device-<clientId>.key.env] [--force]
 * creates the device user `<clientId>@devices.learner.invalid` when absent (scope `device`)
 * and mints its key into the env file: for `clients/uploader` on a machine with no desktop.
 *   ... --ci-mint            PRINTS a new key for the CI minter (scope `ci-mint`: it can only
 *                            approve, seed and revoke test devices), once, for the CI secret.
 *   ... --ci-mint --revoke   deletes the CI minter and every key it holds.
 *   ... --device <clientId> --revoke
 * deletes the device user, every key it holds and its device row.
 *
 * The desktop app does not take a key from here: it pairs through device authorization,
 * approved by an admin in the web app (docs/specs/server-desktop-pairing.md).
 * `ci-*` device ids are reserved for test devices (createTestDevice).
 */
const args = process.argv.slice(2)
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const device = flag('--device')
const ciMint = args.includes('--ci-mint')
const revoke = args.includes('--revoke')
// Before anything is read or opened: with a plain email, --revoke would delete that person's account.
if (revoke && !ciMint && !device) throw new Error('--revoke needs --device <clientId> or --ci-mint')
const email = ciMint ? CI_MINT_EMAIL : device ? deviceEmail(device) : args[0]
if (!email || email.startsWith('--')) throw new Error('usage: mint-api-key.ts <email> | --device <clientId> [--out path] [--force] | --device <clientId> --revoke | --ci-mint [--revoke]')
if (device && !CLIENT_ID_PATTERN.test(device)) throw new Error(`clientId must match ${CLIENT_ID_PATTERN}`)
if (device?.startsWith('ci-')) throw new Error('ci- client ids are reserved for test devices (createTestDevice)')
const out = flag('--out') ?? (device ? `/etc/learner/device-${device}.key.env` : '/etc/learner/agent-key.env')
if (!revoke && !ciMint && existsSync(out) && !args.includes('--force')) throw new Error(`${out} exists; pass --force to replace it`)

const config = loadConfig('api')
const db = createDatabase(config.postgresUrl, { max: 2 })
try {
  if (revoke) {
    const found = await db.kysely.selectFrom('user').select(['id']).where('email', '=', email).executeTakeFirst()
    const keys = found ? (await db.query('DELETE FROM apikey WHERE reference_id = $1', [found.id])).rowCount : 0
    if (found) await db.kysely.deleteFrom('user').where('id', '=', found.id).execute()
    if (device) await db.query('DELETE FROM learner_desktop_devices WHERE client_id = $1', [device])
    console.log(JSON.stringify({ event: ciMint ? 'ci-mint-revoked' : 'device-revoked', ...(device ? { device } : {}), keysDeleted: keys, userDeleted: Boolean(found) }))
    process.exit(0)
  }
  if (!device && !ciMint && !config.adminEmails.includes(email.toLowerCase()) && !await db.kysely.selectFrom('user').select('id').where('email', '=', email).executeTakeFirst()) throw new Error(`No user with email ${email}`)
  const created = await mintMachineKey(db.kysely, createAuth(db.kysely, config, process.env.BETTER_AUTH_SECRET ?? ''), email, ciMint ? 'ci-mint' : device ? `device:${device}` : 'learner-hook')
  if (ciMint) {
    // The operator asked for the secret on this terminal: the key alone on stdout, the receipt on stderr.
    console.log(created.key)
    console.error(JSON.stringify({ event: 'ci-mint-key-minted', keyId: created.keyId, userId: created.userId }))
    process.exit(0)
  }
  // Mode 600 from the first byte, never readable half-written.
  const temp = `${out}.${process.pid}.tmp`
  writeFileSync(temp, `LEARNER_API_KEY=${created.key}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(temp, 0o600)
  renameSync(temp, out)
  console.log(JSON.stringify({ event: 'api-key-minted', keyId: created.keyId, userId: created.userId, ...(device ? { device } : {}), out }))
} finally {
  await db.close()
}
