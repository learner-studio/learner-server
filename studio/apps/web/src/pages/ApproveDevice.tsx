import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { DeviceVerification } from '@learner/contract'
import { Alert } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Field, Input } from '../components/ui/input'
import { apiBase, useSession } from '../lib/api'

type Verification = ReturnType<typeof DeviceVerification.parse>

/** Better Auth's device-authorization endpoints, same origin, the session cookie as the approver. */
async function deviceAuth(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`${apiBase}/api/auth/device${path}`, { credentials: 'include', ...init })
  const body = await response.json().catch(() => null) as { error_description?: string; message?: string } | null
  if (!response.ok) throw new Error(body?.error_description ?? body?.message ?? `HTTP ${response.status}`)
  return body
}

/**
 * Approve a desktop (docs/specs/server-desktop-pairing.md): the desktop shows a code and opens this page with it.
 * Looking the code up claims it for the signed-in admin, who then sees which device asks and approves or denies.
 */
export default function ApproveDevicePage() {
  const [params] = useSearchParams()
  const session = useSession()
  const [userCode, setUserCode] = useState(params.get('user_code') ?? '')
  const [found, setFound] = useState<Verification | null>(null)
  const [done, setDone] = useState<'approved' | 'denied' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const run = (step: () => Promise<void>) => { setError(null); step().catch((e: Error) => setError(e.message)) }
  const lookUp = () => run(async () => { setDone(null); setFound(DeviceVerification.parse(await deviceAuth(`?user_code=${encodeURIComponent(userCode)}`))) })
  const decide = (verdict: 'approve' | 'deny') => run(async () => {
    await deviceAuth(`/${verdict}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userCode }) })
    setDone(verdict === 'approve' ? 'approved' : 'denied')
  })

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-3 p-6">
      <Card inset className="flex flex-col gap-3" data-testid="approve-device">
        <div>
          <strong className="block">Approve a desktop</strong>
          <p className="m-0 text-sm text-ink-soft">Learner Desktop shows a code while it pairs. Approve it only if it is on your screen now.</p>
        </div>
        {session.isPending ? null : !session.data ? <Alert tone="warning" title="Sign in first">Only a signed-in admin can approve a desktop.</Alert> : (<>
          <Field label="Code">
            <div className="flex gap-2">
              <Input className="flex-1 font-mono uppercase" value={userCode} spellCheck={false} autoComplete="off" data-testid="approve-device-code"
                onChange={(e) => { setUserCode(e.target.value.trim()); setFound(null); setDone(null) }} />
              <Button size="sm" disabled={!userCode} onClick={lookUp} data-testid="approve-device-lookup">Look up</Button>
            </div>
          </Field>
          {found && !done && (found.status === 'pending' ? (<>
            <p className="m-0 text-sm">Device <strong className="font-mono" data-testid="approve-device-client">{found.client_id}</strong> asks to pair with this server.</p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => decide('approve')} data-testid="approve-device-approve">Approve</Button>
              <Button size="sm" variant="secondary" onClick={() => decide('deny')} data-testid="approve-device-deny">Deny</Button>
            </div>
          </>) : <Alert tone="neutral" title="Already decided">This code was {found.status}.</Alert>)}
          {done && <Alert tone={done === 'approved' ? 'success' : 'neutral'} title={done === 'approved' ? 'Approved' : 'Denied'} data-testid="approve-device-result">
            {done === 'approved' ? 'The desktop finishes pairing on its own.' : 'The desktop stays unpaired.'}</Alert>}
        </>)}
        {error && <Alert tone="danger" title="Approve a desktop" data-testid="approve-device-error">{error}</Alert>}
      </Card>
    </div>
  )
}
