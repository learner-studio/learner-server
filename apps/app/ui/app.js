// The window: shows the worker's View and the wizard's (both polled) and sends requests back.
// Every element the e2e runner reads has a stable id or data attribute (apps/app/README.md).
const { invoke } = window.__TAURI__.core
const $ = (id) => document.getElementById(id)

// ---------------------------------------------------------------- the setup wizard
const SCREENS = ['server', 'details', 'machine', 'review', 'pair']
const TEXT = { sshHost: 'ssh-host', adminEmail: 'admin-email', publicUrl: 'public-url', existingUrl: 'existing-url', deviceName: 'device-name' }
const CHECKS = { grading: 'grading', hookClaude: 'hook-claude', hookAgy: 'hook-agy', uploader: 'uploader', coaching: 'coaching' }
const WORK = { loading: 'Looking at what has to be done…', ready: '', blocked: 'Setup cannot start yet.', running: 'Working. This can take a few minutes; you can close the window.', failed: 'Fix the problem below, then try again: finished steps are not repeated.', done: 'The server is installed.' }
let wizard

const answers = () => ({
  server: document.querySelector('input[name=server]:checked').value,
  ...Object.fromEntries(Object.entries(TEXT).map(([key, id]) => [key, $(id).value])),
  ...Object.fromEntries(Object.entries(CHECKS).map(([key, id]) => [key, $(id).checked])),
})

/** The inputs take the saved answers when a screen opens, never while someone types. */
function fill(a) {
  document.querySelector(`input[name=server][value=${a.server}]`).checked = true
  for (const [key, id] of Object.entries(TEXT)) $(id).value = a[key]
  for (const [key, id] of Object.entries(CHECKS)) $(id).checked = a[key]
}

async function act(command, args) {
  $('wizard-error').textContent = ''
  try { await invoke(command, args) } catch (why) { $('wizard-error').textContent = String(why) }
  await refresh()
}
const next = () => (wizard.screen === 'review'
  ? act('wizard_do', { action: wizard.work.state === 'blocked' ? 'plan' : 'run' })
  : act('wizard_next', { answers: answers() }))
$('wizard-next').addEventListener('click', next)
for (const form of document.querySelectorAll('form.screen')) form.addEventListener('submit', (e) => { e.preventDefault(); if (!$('wizard-next').hidden && !$('wizard-next').disabled) next() })
for (const [id, action] of [['wizard-back', 'back'], ['wizard-cancel', 'cancel'], ['setup-again', 'restart'], ['approve-retry', 'approve']]) {
  $(id).addEventListener('click', () => act('wizard_do', { action }))
}
$('pair-start').addEventListener('click', () => act('start_pairing', { apiUrl: $('server-url').value, clientId: $('client-id').value }))

// An answer being corrected is no longer the one the error was about.
$('wizard').addEventListener('input', () => { $('wizard-error').textContent = '' })

/** Replaces a list's items only when they changed. */
function list(id, items, make) {
  const key = JSON.stringify(items)
  if ($(id).dataset.key === key) return
  $(id).dataset.key = key
  $(id).replaceChildren(...items.map(make))
}
function line(tag, text) {
  const e = document.createElement(tag)
  e.textContent = text
  return e
}
function step(s) {
  const li = line('li', '')
  li.dataset.stepId = s.id
  li.dataset.state = s.state
  li.append(line('strong', s.title))
  // The step that stopped the setup: its message is the problem shown below the list.
  for (const text of [s.detail, s.message === wizard.work.problem ? '' : s.message]) if (text) li.append(line('small', text))
  return li
}

function summary(w) {
  const a = w.answers
  if (a.server === 'existing') return `This machine will connect to ${a.existingUrl}. Nothing is installed on the server.`
  const where = a.server === 'ssh' ? `on ${a.sshHost}, over SSH` : 'on this computer'
  return `The server will be installed ${where}, with Hindsight and GrowthBook. Its admin is ${a.adminEmail}; background grading is ${a.grading ? 'on' : 'off'}. ${w.installed ? 'It was installed already; starting again changes only what is missing.' : 'Nothing has changed yet.'}`
}

function showWizard(w, v) {
  const opened = wizard?.screen !== w.screen
  wizard = w
  const setup = w.screen !== 'done'
  $('wizard').hidden = !setup
  $('home').hidden = setup
  $('wizard').dataset.screen = w.screen
  if (opened) { fill(w.answers); $('wizard-error').textContent = ''; window.scrollTo(0, 0) }
  if (!setup) return
  $('wizard-step').textContent = `Step ${SCREENS.indexOf(w.screen) + 1} of ${SCREENS.length}`
  for (const form of document.querySelectorAll('form.screen')) form.hidden = form.dataset.screen !== w.screen
  for (const part of document.querySelectorAll('[data-server]')) part.hidden = !part.dataset.server.split(' ').includes(w.answers.server)

  const mac = w.os === 'macos'
  $('server-local-name').textContent = mac ? 'On this Mac' : 'On this computer'
  $('server-local').disabled = Boolean(w.localBlocked)
  if (w.localBlocked) $('server-local-note').textContent = w.localBlocked
  $('coaching-part').hidden = !mac
  $('coaching').disabled = Boolean(w.coachingBlocked)
  if (w.coachingBlocked) $('coaching-note').textContent = w.coachingBlocked

  const { state, steps, notes, problem, log } = w.work
  const busy = w.screen === 'review' && (state === 'loading' || state === 'running')
  const connect = w.answers.server === 'existing'
  $('review-title').textContent = { running: 'Installing the server', failed: 'Setup stopped' }[state] ?? 'Check, then start'
  $('review-summary').textContent = state === 'running' || state === 'failed' ? '' : summary(w)
  $('work-state').dataset.state = state
  $('work-state').textContent = connect && state === 'loading' ? 'Checking that the server answers…' : WORK[state] ?? ''
  $('work-problem').textContent = problem
  list('setup-steps', steps, step)
  list('setup-notes', notes, (n) => line('li', n))
  list('afterwards', w.afterwards, (t) => line('li', t))
  $('afterwards-title').textContent = connect ? 'The app will' : 'Then the app will'
  $('log-part').hidden = log.length === 0
  if ($('setup-log').textContent !== log.join('\n')) $('setup-log').textContent = log.join('\n')

  $('pair-explain').textContent = w.approval.state === 'failed' ? '' : w.installed
    ? 'The app approves its own code on the server you just installed. You do not have to do anything.'
    : "Open the link, sign in as the server's admin and approve this code. The app goes on by itself."
  $('approval').dataset.state = w.approval.state
  $('approval').textContent = !v.userCode ? '' : w.approval.state === 'failed'
    ? `The app could not approve the code itself (${w.approval.message}). Try again, or open the link and approve it as the admin.`
    : w.approval.state === 'running' ? 'Approving the code on the server…' : ''
  $('approve-retry').hidden = !(v.userCode && w.approval.state === 'failed')

  $('wizard-back').hidden = w.screen === 'server'
  $('wizard-back').disabled = state === 'running' || v.pairState === 'exchanging'
  $('wizard-cancel').hidden = !v.paired
  $('wizard-cancel').disabled = state === 'running' || v.pairState === 'exchanging'
  $('wizard-next').hidden = w.screen === 'pair'
  $('wizard-next').disabled = busy
  $('wizard-next').textContent = w.screen !== 'review' ? 'Next'
    : state === 'blocked' || state === 'failed' ? 'Try again' : state === 'running' ? 'Installing…' : connect ? 'Connect' : 'Install now'
}

// ---------------------------------------------------------------- pairing and the main view
function note(n) {
  const li = document.createElement('li')
  li.dataset.runId = n.runId
  li.dataset.opened = String(n.opened)
  li.textContent = `${n.conceptName}: ${n.line}` + (n.quote ? ` · “${n.quote}”` : '')
  li.addEventListener('click', () => invoke('open_notification', { runId: n.runId }))
  return li
}

let target
function showApp(v) {
  if (target !== v.apiUrl + v.clientId) { $('server-url').value = v.apiUrl; $('client-id').value = v.clientId; target = v.apiUrl + v.clientId }
  $('health').dataset.state = v.health
  $('health-reason').textContent = v.health === 'green' ? 'OK' : v.healthReason
  $('pair-status').dataset.state = v.pairState
  $('pair-status').textContent = { checking: 'Checking the server…', waiting: 'Waiting for approval…', exchanging: 'Approved. Finishing…', paired: 'Paired', denied: 'Denied', expired: 'The code expired', error: 'Pairing stopped' }[v.pairState] ?? ''
  $('pair-message').textContent = v.pairMessage
  $('user-code').textContent = v.userCode ?? ''
  $('verify-link').textContent = v.verifyUrl ?? ''
  $('verify-link').href = v.verifyUrl ?? '#'
  $('pair-start').disabled = ['checking', 'exchanging'].includes(v.pairState)
  $('paired-with').textContent = v.paired ? `Paired with ${v.apiUrl} as ${v.clientId}.` : ''
  $('baseline').textContent = v.baseline ?? ''
  list('notifications', v.notifications, note)
  $('heartbeat').dataset.count = String(v.heartbeats)
  $('heartbeat').dataset.endpointsVersion = v.endpointsVersion ?? ''
  $('heartbeat').dataset.pairingState = v.pairingState ?? ''
  $('heartbeat').textContent = `${v.heartbeats} heartbeats · endpoints ${v.endpointsVersion ?? 'not fetched'} · pairing ${v.pairingState ?? 'unknown'}`
  $('moved').textContent = v.moved ? `The server advertises its API at ${v.moved}; run setup again with that URL to switch.` : ''
  $('uploads').dataset.sent = String(v.chatsSent)
  $('uploads').textContent = `chats sent: ${v.chatsSent} · transcript uploader: ${v.uploader}`
  $('hook').textContent = `Live feedback hook: ${v.hook || 'not run yet'}`
}

async function refresh() {
  const [v, w] = await Promise.all([invoke('view'), invoke('wizard_view')])
  showApp(v)
  showWizard(w, v)
}
setInterval(() => refresh().catch(() => {}), 500)
refresh()
