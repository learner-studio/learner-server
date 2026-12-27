// The window: shows the worker's View (polled) and sends three requests back.
// Every element the e2e runner reads has a stable id or data attribute (apps/app/README.md).
const { invoke } = window.__TAURI__.core
const $ = (id) => document.getElementById(id)
let filled = false

$('pair-start').addEventListener('click', () => {
  invoke('start_pairing', { apiUrl: $('server-url').value, clientId: $('client-id').value })
})

function note(n) {
  const li = document.createElement('li')
  li.dataset.runId = n.runId
  li.dataset.opened = String(n.opened)
  li.textContent = `${n.conceptName}: ${n.line}` + (n.quote ? ` · “${n.quote}”` : '')
  li.addEventListener('click', () => invoke('open_notification', { runId: n.runId }))
  return li
}

async function refresh() {
  const v = await invoke('view')
  if (!filled) { $('server-url').value = v.apiUrl; $('client-id').value = v.clientId; filled = true }
  $('health').dataset.state = v.health
  $('health-reason').textContent = v.health === 'green' ? 'OK' : v.healthReason
  $('pair-status').dataset.state = v.pairState
  $('pair-status').textContent = v.pairState
  $('pair-message').textContent = v.pairMessage
  $('user-code').textContent = v.userCode ?? ''
  $('verify-link').textContent = v.verifyUrl ?? ''
  $('verify-link').href = v.verifyUrl ?? '#'
  $('pair-start').disabled = ['checking', 'waiting', 'exchanging'].includes(v.pairState)
  $('baseline').textContent = v.baseline ?? ''
  const key = JSON.stringify(v.notifications)
  if ($('notifications').dataset.key !== key) {
    $('notifications').dataset.key = key
    $('notifications').replaceChildren(...v.notifications.map(note))
  }
  $('heartbeat').dataset.count = String(v.heartbeats)
  $('heartbeat').dataset.endpointsVersion = v.endpointsVersion ?? ''
  $('heartbeat').dataset.pairingState = v.pairingState ?? ''
  $('heartbeat').textContent = `${v.heartbeats} heartbeats · endpoints ${v.endpointsVersion ?? 'not fetched'} · pairing ${v.pairingState ?? 'unknown'}`
  $('moved').textContent = v.moved ? `The server advertises its API at ${v.moved}; pair again with that URL to switch.` : ''
  $('uploads').dataset.sent = String(v.chatsSent)
  $('uploads').textContent = `chats sent: ${v.chatsSent} · transcript uploader: ${v.uploader}`
  $('hook').textContent = `Claude Code hook: ${v.hook || 'not run yet'}`
}

setInterval(() => refresh().catch(() => {}), 500)
refresh()
