import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { createLearnerClient, DEVICE_AUTH, DEVICE_GRANT_TYPE, DesktopClientId, DeviceCodeResponse, DeviceTokenError, DeviceTokenResponse, RpcError } from '@learner/contract'

/**
 * Pair this machine with a remote Learner server, without the desktop app: device authorization
 * (docs/specs/server-desktop-pairing.md). It shows a short code, an admin of the server approves it, and the key goes
 * to a mode-600 file that the hook and the uploader read. The key is never printed.
 */
export const KEY_FILE = join(homedir(), '.learner/device-key.env')

/** A client id from this machine's name; `ci-` ids are reserved for test devices. */
export const defaultClientId = (name = hostname()) => {
  const id = name.toLowerCase().replace(/\..*$/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63)
  return !id ? 'my-computer' : id.startsWith('ci-') ? `my-${id}` : id
}

/** Does the server take the key in `keyFile` as this device's? An unreachable server throws. */
export async function paired(serverUrl: string, clientId: string, keyFile = KEY_FILE): Promise<boolean> {
  const apiKey = (await readFile(keyFile, 'utf8').catch(() => '')).match(/^LEARNER_API_KEY=(.+)$/m)?.[1]
  if (!apiKey) return false
  return createLearnerClient({ baseUrl: serverUrl, apiKey })('getPairingEndpoints', { clientId }, { timeoutMs: 10_000 })
    .then(() => true, (error: unknown) => { if (error instanceof RpcError && error.status < 500) return false; throw error })
}

export async function pair(options: { serverUrl: string; clientId: string; keyFile?: string; onCode: (code: { userCode: string; url?: string }) => void | Promise<void> }) {
  const { serverUrl, keyFile = KEY_FILE, onCode } = options
  const clientId = DesktopClientId.parse(options.clientId)
  const post = (path: string, body: unknown) => fetch(`${serverUrl}${path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  const asked = await post(DEVICE_AUTH.code, { client_id: clientId })
  if (!asked.ok) throw new Error(`${serverUrl} refused to start pairing (HTTP ${asked.status})`)
  const code = DeviceCodeResponse.parse(await asked.json())
  await onCode({ userCode: code.user_code, url: code.verification_uri_complete })

  let wait = code.interval, token: string | undefined
  while (!token) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000))
    const answer = await post(DEVICE_AUTH.token, { grant_type: DEVICE_GRANT_TYPE, device_code: code.device_code, client_id: clientId })
    if (answer.ok) { token = DeviceTokenResponse.parse(await answer.json()).access_token; break }
    const error = DeviceTokenError.safeParse(await answer.json().catch(() => null)).data?.error
    if (error === 'slow_down') wait += 5
    else if (error !== 'authorization_pending') throw new Error(error === 'access_denied' ? 'the pairing was denied' : error === 'expired_token' ? 'the code expired before anyone approved it: run this again' : `pairing failed (HTTP ${answer.status})`)
  }
  // The pairing session is a bearer token, good for the exchange and the confirm only.
  const bearer = token
  const call = createLearnerClient({ baseUrl: serverUrl, fetch: ((url: string, init: RequestInit) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${bearer}` } })) as typeof fetch })
  const { apiKey } = await call('exchangeDeviceSession', { clientId })
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 })
  await writeFile(`${keyFile}.tmp`, `LEARNER_API_KEY=${apiKey}\n`, { mode: 0o600 })
  await chmod(`${keyFile}.tmp`, 0o600)
  await rename(`${keyFile}.tmp`, keyFile)
  await call('confirmDeviceKey', { clientId })
}
