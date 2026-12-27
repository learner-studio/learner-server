import { useMutation, useQuery, type UseQueryOptions } from '@tanstack/react-query'
import { createLearnerClient, RpcError, type LearnerClient, type RpcInput, type RpcName, type RpcOutput } from '@learner/contract'
import { appCall, appView, inApp, webSession } from './native'

/**
 * Where the API answers, relative to this origin. Vite's `base` doubles as the
 * API prefix: a build served at the API's own root uses `/rpc`, while the build
 * behind a shared host's reverse proxy (`LEARNER_WEB_BASE=/learner/`) calls
 * `/learner/rpc`, which the proxy strips before it reaches the API.
 */
export const apiBase = import.meta.env.BASE_URL.replace(/\/$/, '')

/** In a browser, same-origin with the session cookie; in the app, the paired server as the device's owner. */
export const call: LearnerClient = inApp ? appCall : createLearnerClient({ baseUrl: apiBase })

/** `refetchInterval` may be a function of the query, so a page polls only while a run is still moving. */
export function useRpcQuery<N extends RpcName>(name: N, data: RpcInput<N>, options: Pick<UseQueryOptions<RpcOutput<N>, Error, RpcOutput<N>, readonly unknown[]>, 'refetchInterval' | 'enabled'> = {}) {
  return useQuery({
    queryKey: [name, data], queryFn: () => call(name, data),
    // An auth refusal will not fix itself by retrying.
    retry: (count, error) => !(error instanceof RpcError && error.status < 500) && count < 2,
    ...options,
  })
}

export function useRpcMutation<N extends RpcName>(name: N) {
  return useMutation({ mutationFn: (data: RpcInput<N>) => call(name, data) })
}

export interface SessionUser { id: string; name: string; email: string }

/** Better Auth's session endpoint; `null` when signed out. In the app, the paired device; `null` when unpaired. */
export function useSession() {
  return useQuery({
    queryKey: ['session'],
    queryFn: async () => {
      if (inApp) {
        if (!await webSession()) return null
        const { clientId } = await appView()
        return { id: clientId, name: clientId, email: '' }
      }
      const response = await fetch(`${apiBase}/api/auth/get-session`, { credentials: 'include' })
      if (!response.ok) return null
      const body = await response.json() as { user?: SessionUser } | null
      return body?.user ?? null
    },
    retry: false,
  })
}

export async function signOut() {
  await fetch(`${apiBase}/api/auth/sign-out`, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' })
}
