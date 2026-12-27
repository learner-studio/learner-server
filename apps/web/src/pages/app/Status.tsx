import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { openNotification, useAppView } from '../../lib/native'
import { errorText } from '../learning/learning-model'

/** What the app is doing on this computer: its link to the server, the chats it sends, the hook, the mastery feed. */
export default function AppStatusPage() {
  const { data: v, error } = useAppView()
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-3 p-6" data-testid="app-status">
      {error && <Alert tone="danger" title="Status">{errorText(error)}</Alert>}
      {v && <>
        <Card inset className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <strong>This computer</strong>
            <Badge tone={v.health === 'green' ? 'success' : 'danger'} data-testid="app-health" data-state={v.health}>{v.health === 'green' ? 'OK' : v.healthReason}</Badge>
          </div>
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm [&_dd]:m-0 [&_dd]:break-words [&_dt]:text-ink-soft">
            <dt>Server</dt><dd>{v.paired ? v.apiUrl : 'Not paired'}</dd>
            <dt>Heartbeats</dt><dd data-testid="app-heartbeats" data-count={v.heartbeats}>{v.heartbeats}, pairing {v.pairingState ?? 'unknown'}</dd>
            <dt>Endpoints</dt><dd>{v.endpointsVersion ?? 'Not fetched'}</dd>
            <dt>Chats sent</dt><dd data-testid="app-chats" data-sent={v.chatsSent}>{v.chatsSent}</dd>
            <dt>Transcript uploader</dt><dd>{v.uploader || 'Not started'}</dd>
            <dt>Claude Code hook</dt><dd>{v.hook || 'Not run yet'}</dd>
          </dl>
        </Card>
        <Card inset className="flex flex-col gap-2">
          <strong>Mastery</strong>
          {v.baseline && <p className="m-0 text-sm text-ink-soft">{v.baseline}</p>}
          {v.notifications.length === 0 && <p className="m-0 text-sm text-ink-soft">No changes yet.</p>}
          {v.notifications.map((n) => (
            <Button key={n.runId} variant="ghost" size="sm" className="h-auto justify-start text-left whitespace-normal" data-testid="app-notification" data-opened={n.opened} onClick={() => void openNotification(n.runId)}>
              <span>{!n.opened && <span aria-label="New">● </span>}<strong>{n.conceptName}</strong>: {n.line}{n.quote && ` · “${n.quote}”`}</span>
            </Button>
          ))}
        </Card>
      </>}
    </div>
  )
}
