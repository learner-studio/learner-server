import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { useQuery } from '@tanstack/react-query'
import { createLearnerClient, RpcError, type LearnerClient } from '@learner/contract'

/** The one file that may import `@tauri-apps/*` (tests/separation.test.ts): every native call goes through here. */
export { invoke }

/** True in the Learner app (apps/web/src-tauri), which bundles this same build; false in a browser. */
export const inApp = '__TAURI_INTERNALS__' in globalThis

/** An hour as the device's owner on the paired server. Rust opens it (`web_session`) with the device key, which never comes here. */
export interface WebSession { apiBase: string; token: string; expiresAt: string }

/** In memory only: the token never goes to browser storage, a URL or a log. "Not paired" is not remembered. */
let held: WebSession | undefined
let opening: Promise<WebSession | null> | undefined
export async function webSession(): Promise<WebSession | null> {
  if (held && Date.parse(held.expiresAt) - Date.now() > 60_000) return held
  // One session for all the calls a page makes at once.
  opening ??= invoke<WebSession | null>('web_session').finally(() => { opening = undefined })
  held = await opening ?? undefined
  return held ?? null
}
export const forgetSession = () => { held = undefined }

/** The app's client: cross-origin to the paired server, so a bearer token authenticates instead of a cookie. */
export const appCall: LearnerClient = async (name, data, options) => {
  const send = async () => {
    const session = await webSession()
    if (!session) throw new RpcError(name, 401, 'This app is not paired with a server yet.')
    return createLearnerClient({ baseUrl: session.apiBase, token: session.token })(name, data, options)
  }
  try { return await send() } catch (error) {
    // The session ended early (the device was paired again): one new one. A 401 never ran the function, so nothing runs twice.
    if (!held || !(error instanceof RpcError && error.status === 401)) throw error
    forgetSession()
    return send()
  }
}

/** What the app's background worker reports (`View` in the Rust core). */
export interface AppView {
  pairState: 'idle' | 'checking' | 'waiting' | 'exchanging' | 'paired' | 'denied' | 'expired' | 'error'
  pairMessage: string
  userCode: string | null
  verifyUrl: string | null
  apiUrl: string
  clientId: string
  paired: boolean
  health: 'green' | 'red'
  healthReason: string
  notifications: { runId: string; line: string; conceptName: string; quote: string | null; completedAt: string; opened: boolean }[]
  baseline: string | null
  heartbeats: number
  endpointsVersion: string | null
  pairingState: string | null
  moved: string | null
  chatsSent: number
  uploader: string
  hook: string
}

/** The system's file chooser, for one zip; null when it was closed. */
export const pickZip = () => open({ multiple: false, directory: false, filters: [{ name: 'Data export', extensions: ['zip'] }] })

export const appView = () => invoke<AppView>('view')
export const useAppView = () => useQuery({ queryKey: ['app-view'], queryFn: appView, enabled: inApp, refetchInterval: 1000, retry: false })
export const startPairing = (apiUrl: string, clientId: string) => invoke<void>('start_pairing', { apiUrl, clientId })
export const openNotification = (runId: string) => invoke<void>('open_notification', { runId })
