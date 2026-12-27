import { invoke } from '@tauri-apps/api/core'
import { useQuery } from '@tanstack/react-query'
import { createLearnerClient, RpcError, type LearnerClient } from '@learner/contract'

/** True in the Learner app (apps/web/src-tauri), which bundles this same build; false in a browser. */
export const inApp = '__TAURI_INTERNALS__' in globalThis

/** The server this app is paired with, from the Rust side (`paired_server`): the key lives in the system keychain. */
export interface PairedServer { apiUrl: string; clientId: string; deviceKey: string }

/** In memory only: the key never goes to browser storage, a URL or a log. "Not paired" is not remembered. */
let paired: PairedServer | undefined
export async function pairedServer(): Promise<PairedServer | null> {
  paired ??= await invoke<PairedServer | null>('paired_server') ?? undefined
  return paired ?? null
}
export const forgetServer = () => { paired = undefined }

/** The app's client: cross-origin to the paired server, so the device key authenticates instead of a cookie. */
export const appCall: LearnerClient = async (name, data, options) => {
  const server = await pairedServer()
  if (!server) throw new RpcError(name, 401, 'This app is not paired with a server yet.')
  return createLearnerClient({ baseUrl: server.apiUrl, apiKey: server.deviceKey })(name, data, options)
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

export const useAppView = () => useQuery({ queryKey: ['app-view'], queryFn: () => invoke<AppView>('view'), enabled: inApp, refetchInterval: 1000, retry: false })
export const startPairing = (apiUrl: string, clientId: string) => invoke<void>('start_pairing', { apiUrl, clientId })
export const openNotification = (runId: string) => invoke<void>('open_notification', { runId })
