import { useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Field, Input } from '../../components/ui/input'
import { startPairing, useAppView, type AppView } from '../../lib/native'
import { MacFeatures } from './MacFeatures'
import { RunSetupAgain } from './Setup'
import { errorText } from '../learning/learning-model'

const PAIR_STATE: Record<AppView['pairState'], string> = {
  idle: 'Not pairing', checking: 'Checking the server', waiting: 'Waiting for approval', exchanging: 'Finishing',
  paired: 'Paired', denied: 'Denied', expired: 'The code expired', error: 'Pairing failed',
}

/** Which server this app belongs to. Pairing runs in the app's worker: this page starts it and shows the code. */
export default function AppSettingsPage() {
  const view = useAppView()
  // Untouched fields follow the worker, which knows the pinned server and this computer's id.
  const [edits, setEdits] = useState<{ apiUrl?: string; clientId?: string }>({})
  const [error, setError] = useState<string | null>(null)
  const v = view.data
  const apiUrl = edits.apiUrl ?? v?.apiUrl ?? '', clientId = edits.clientId ?? v?.clientId ?? ''
  const busy = v && ['checking', 'waiting', 'exchanging'].includes(v.pairState)
  const pair = () => { setError(null); startPairing(apiUrl, clientId).then(() => view.refetch(), (e) => setError(errorText(e))) }
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-3 p-6">
      <Card inset className="flex flex-col gap-3" data-testid="app-settings">
        <div>
          <strong className="block">Server</strong>
          <p className="m-0 text-sm text-ink-soft">{v?.paired ? `This app is paired with ${v.apiUrl}. Pair again to change the server.` : 'Pair this app with your Learner server.'}</p>
        </div>
        <Field label="Server address"><Input type="url" value={apiUrl} spellCheck={false} autoComplete="off" data-testid="app-server-url" onChange={(e) => setEdits({ ...edits, apiUrl: e.target.value.trim() })} /></Field>
        <Field label="Device id"><Input value={clientId} spellCheck={false} autoComplete="off" data-testid="app-client-id" onChange={(e) => setEdits({ ...edits, clientId: e.target.value.trim() })} /></Field>
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={!v || busy || !apiUrl || !clientId} onClick={pair} data-testid="app-pair">Pair</Button>
          {v && <span className="text-sm text-ink-soft" data-testid="app-pair-state" data-state={v.pairState}>{PAIR_STATE[v.pairState]}{v.pairMessage && `: ${v.pairMessage}`}</span>}
          <RunSetupAgain />
        </div>
        {v?.pairState === 'waiting' && v.userCode && <Alert title="Approve this code on the server">
          <strong className="block font-mono text-2xl tracking-widest select-all" data-testid="app-user-code">{v.userCode}</strong>
          {v.verifyUrl && <span className="block">Open this address in a browser where you are signed in as an admin: <span className="font-mono break-all select-all" data-testid="app-verify-url">{v.verifyUrl}</span></span>}
        </Alert>}
        {v?.moved && <Alert tone="warning" title="The server has moved">It now answers at <span className="font-mono break-all">{v.moved}</span>. Pair again with that address to switch.</Alert>}
        {(error ?? view.error) && <Alert tone="danger" title="Settings">{error ?? errorText(view.error)}</Alert>}
      </Card>
      <MacFeatures />
    </div>
  )
}
