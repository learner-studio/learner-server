// The macOS features (coaching, screenpipe, chat export): shown only where the app has its
// helper (src-tauri/src/native.rs). The controls are built from the settings the helper reports.
;(() => {
  const { invoke } = window.__TAURI__.core
  const box = document.getElementById('native')
  const FEATURES = {
    coach: 'Coach my talk time (microphone, wristband, Voice ID)',
    capture: 'Watch screenpipe and keep it recording',
    chats: 'Export my ChatGPT and Claude chats every hour',
  }
  const SETTINGS = {
    onlyDuringCalls: 'Cue only during calls',
    assignmentMode: ['Condition', { cluster_randomized: 'Randomized per meeting', baseline: 'Baseline', caw_audio: 'Audio chime', pavlok_shock: 'Wristband shock', haptic_vibe: 'Wristband vibration' }],
    wristband: 'Use the wristband',
    keepConnected: 'Keep the wristband connected',
    reward: 'Reward short turns with a vibration',
    preset: ['Cue preset', { both_shock: 'Shock, then shock', vibe_shock: 'Vibration, then shock', shock_vibe: 'Shock, then vibration', both_vibe: 'Vibration, then vibration', both_dual: 'Shock and vibration', all_zero: 'Silent' }],
    warningZap: 'Shock at 30 s (%)',
    warningVibe: 'Vibration at 30 s (%)',
    warningBeep: 'Beep at 30 s',
    hardStopZap: 'Shock at 60 s (%)',
    hardStopVibe: 'Vibration at 60 s (%)',
    voiceIndicator: 'Show the "am I talking?" indicator',
    signInBrowser: ['Sign in to chats from', { brave: 'Brave', chrome: 'Chrome' }],
  }
  let refused = ''
  // A control just changed keeps its value until the helper has reported it.
  const touched = new Map()
  const settled = (name) => Date.now() - (touched.get(name) ?? 0) > 2500
  const send = (command) => invoke('native_command', { command }).then(() => { refused = '' }, (e) => { refused = String(e); touched.clear() }).then(refresh)

  const el = (tag, props, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e }
  const button = (text, command) => el('button', { textContent: text, onclick: () => send(typeof command === 'function' ? command() : command) })

  const features = {}
  const lines = el('ul', { id: 'native-state' })
  const message = el('p', { id: 'native-message' })
  const signIns = el('p', {})
  const controls = el('div', { id: 'native-settings', hidden: true })
  const fields = {}

  box.append(el('h2', { textContent: 'On this Mac' }))
  for (const [name, text] of Object.entries(FEATURES)) {
    features[name] = el('input', { type: 'checkbox', onchange: () => { touched.set('features', Date.now()); send({ cmd: 'features', value: Object.keys(features).filter((f) => features[f].checked) }) } })
    box.append(el('label', { className: 'check' }, features[name], ` ${text}`))
  }
  box.append(lines, message, signIns, controls)

  for (const [key, spec] of Object.entries(SETTINGS)) {
    const [text, options] = Array.isArray(spec) ? spec : [spec]
    const set = (value) => { touched.set(key, Date.now()); return send({ cmd: 'set', key, value }) }
    if (options) {
      const choices = Object.entries(options).map(([value, label]) => el('option', { value, textContent: label }))
      fields[key] = el('select', { onchange: (e) => set(e.target.value) }, el('option', { value: '', textContent: 'Custom', disabled: true, hidden: true }), ...choices)
      controls.append(el('label', {}, `${text} `, fields[key]))
    } else if (text.endsWith('(%)')) {
      fields[key] = el('input', { type: 'number', min: 0, max: 100, onchange: (e) => set(e.target.valueAsNumber) })
      controls.append(el('label', {}, `${text} `, fields[key]))
    } else {
      fields[key] = el('input', { type: 'checkbox', onchange: (e) => set(e.target.checked) })
      controls.append(el('label', { className: 'check' }, fields[key], ` ${text}`))
    }
  }
  const token = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Pavlok cloud token (used when Bluetooth is down)' })
  const strength = el('input', { type: 'number', min: 1, max: 100, value: 10 })
  const kind = el('select', {}, ...['vibe', 'beep', 'zap'].map((m) => el('option', { value: m, textContent: m })))
  controls.append(
    el('p', {}, token, button('Save token', () => { const value = token.value; token.value = ''; return { cmd: 'set', key: 'pavlokToken', value } })),
    el('p', {}, kind, strength, button('Test the wristband', () => ({ cmd: 'test_fire', modality: kind.value, intensity: strength.valueAsNumber })), button('Find the wristband', { cmd: 'scan_wristband' })),
    el('p', {}, button('Enroll my voice', { cmd: 'enroll_voice' }), button('Reset this turn', { cmd: 'reset_streak' }), button('Export chats now', { cmd: 'export_now' })),
  )

  function summary(v) {
    const s = v.state ?? {}
    const out = []
    if (s.capture) out.push(`screenpipe: ${s.capture.state}${s.capture.detail ? ` (${s.capture.detail})` : ''}`)
    if (s.coach) {
      const where = s.coach.listening ? 'listening on the microphone' : 'timing from screenpipe'
      out.push(`Coach: ${s.coach.talkSec ? `talking for ${s.coach.talkSec} s` : where}${s.coach.call ? ` · in ${s.coach.call}` : ''} · ${s.coach.arm}${s.coach.problem ? ` · ${s.coach.problem}` : ''}`)
      out.push(`Wristband: ${s.wristband.status}`, `Voice ID: ${s.voiceId.status}`)
    }
    if (s.chats) out.push(`Chat export: ${s.chats.running ? 'running' : s.chats.summary}`)
    if (s.trials) out.push(`Trials: ${s.trials.total} recorded · ${s.trials.unsent} to send${s.trials.parked ? ` · ${s.trials.parked} refused` : ''}`)
    for (const p of s.problems ?? []) out.push(`${p.source}: ${p.text}`)
    return out
  }

  async function refresh() {
    const v = await invoke('native_status')
    box.hidden = !v.supported
    if (!v.supported) return
    if (settled('features')) for (const [name, input] of Object.entries(features)) input.checked = v.features.includes(name)
    box.dataset.running = String(v.running)
    const texts = v.features.length ? (v.running ? summary(v) : [v.problem ?? 'starting']) : ['Nothing is switched on.']
    if (lines.dataset.key !== texts.join('\n')) {
      lines.dataset.key = texts.join('\n')
      lines.replaceChildren(...texts.map((t) => el('li', { textContent: t })))
    }
    message.textContent = refused || v.message || ''
    const expired = (v.state?.chats?.expiredLogins ?? []).join(',')
    if (signIns.dataset.key !== expired) {
      signIns.dataset.key = expired
      signIns.replaceChildren(...expired.split(',').filter(Boolean).map((provider) => button(`Sign in to ${provider} again`, { cmd: 'sign_in', provider })))
    }
    const settings = v.state?.settings
    controls.hidden = !settings
    if (!settings) return
    for (const [key, input] of Object.entries(fields)) {
      if (!settled(key) || (input === document.activeElement && input.type === 'number')) continue
      if (input.type === 'checkbox') input.checked = settings[key]
      else input.value = settings[key] ?? ''
    }
  }

  setInterval(() => refresh().catch(() => {}), 1000)
  refresh().catch(() => {})
})()
