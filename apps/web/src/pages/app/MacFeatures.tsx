import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Field, Input, Select } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { chatImports, EXPORT_HELP, FEATURES, IMPORT, importExportFile, macCommand, macStatus, setChatImports, openScreenpipe, SCREENPIPE_PAGE, stateLines, type MacFeature, type MacSettings } from '../../lib/mac-features'
import { inApp } from '../../lib/native'

const SWITCHES = {
  onlyDuringCalls: 'Cue only during calls', wristband: 'Use the wristband', keepConnected: 'Keep the wristband connected',
  reward: 'Reward short turns with a vibration', warningBeep: 'Beep at 30 s', voiceIndicator: 'Show the "am I talking?" indicator',
} as const
const CHOICES = {
  assignmentMode: ['Condition', { cluster_randomized: 'Randomized per meeting', baseline: 'Baseline', caw_audio: 'Audio chime', pavlok_shock: 'Wristband shock', haptic_vibe: 'Wristband vibration' }],
  preset: ['Cue preset', { both_shock: 'Shock, then shock', vibe_shock: 'Vibration, then shock', shock_vibe: 'Shock, then vibration', both_vibe: 'Vibration, then vibration', both_dual: 'Shock and vibration', all_zero: 'Silent' }],
  signInBrowser: ['Sign in to chats from', { brave: 'Brave', chrome: 'Chrome' }],
} as const
const LEVELS = { warningZap: 'Shock at 30 s (%)', warningVibe: 'Vibration at 30 s (%)', hardStopZap: 'Shock at 60 s (%)', hardStopVibe: 'Vibration at 60 s (%)' } as const
const keys = <T extends object>(of: T) => Object.keys(of) as (keyof T)[]
/** How long a control shows what was just chosen, before the helper has reported it. */
const SETTLE_MS = 2500

/** The Mac's own features, which the helper in the app's bundle runs (src-tauri/src/native.rs). Nothing where there is none. */
export function MacFeatures() {
  const { data: status, refetch } = useQuery({ queryKey: ['app-view', 'mac'], queryFn: macStatus, enabled: inApp, refetchInterval: 1000, retry: false })
  const { data: imports, refetch: refetchImports } = useQuery({ queryKey: ['app-view', 'chat-imports'], queryFn: chatImports, enabled: inApp, refetchInterval: 1000, retry: false })
  const [chosen, setChosen] = useState<Record<string, { value: unknown; at: number }>>({})
  const [refused, setRefused] = useState('')
  const [test, setTest] = useState({ modality: 'vibe', intensity: 10 })
  const [token, setToken] = useState('')
  if (!status?.supported) return null

  const send = (command: Record<string, unknown>) =>
    macCommand(command).then(() => setRefused(''), (e: unknown) => { setRefused(String(e)); setChosen({}) }).then(() => refetch())
  const choose = (key: string, value: unknown, command: Record<string, unknown>) => {
    setChosen((c) => ({ ...c, [key]: { value, at: Date.now() } }))
    void send(command)
  }
  const shown = <T,>(key: string, reported: T): T => {
    const c = chosen[key]
    return c && Date.now() - c.at < SETTLE_MS ? c.value as T : reported
  }
  const set = (key: keyof MacSettings, value: unknown) => choose(key, value, { cmd: 'set', key, value })
  const action = (label: ReactNode, command: Record<string, unknown>, disabled = false) => <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void send(command)}>{label}</Button>

  const features = shown<MacFeature[]>('features', status.features), settings = status.state?.settings
  const toggle = (f: MacFeature, on: boolean) => {
    const value = keys(FEATURES).filter((k) => (k === f ? on : features.includes(k)))
    choose('features', value, { cmd: 'features', value })
  }
  /** The export import is the app's own, not the helper's: its refusals show in the same place. */
  const importing = (done: Promise<unknown>) => done.then(() => setRefused(''), (e: unknown) => { setRefused(String(e)); setChosen({}) }).then(() => refetchImports())
  const has = (f: MacFeature) => Boolean(status.state?.features?.includes(f))
  return (
    <Card inset className="flex flex-col gap-3" data-testid="mac-features" data-running={status.running}>
      <div>
        <strong className="block">On this Mac</strong>
        <p className="m-0 text-sm text-ink-soft">Off until you switch them on. macOS then asks for what each one needs.</p>
      </div>
      {keys(FEATURES).map((f) => f === 'chats' ? null : <Switch key={f} {...FEATURES[f]} checked={features.includes(f)} onCheckedChange={(on) => toggle(f, on)} />)}
      <Switch {...IMPORT} checked={shown('imports', Boolean(imports?.on))} onCheckedChange={(on) => { setChosen((c) => ({ ...c, imports: { value: on, at: Date.now() } })); void importing(setChatImports(on)) }} />
      {imports?.on && <div className="flex flex-col gap-1 pl-12 text-sm text-ink-soft" data-testid="mac-chat-imports" data-imported={imports.imported}>
        <span>How to request the export: {EXPORT_HELP.map(([name, page]) => <a key={name} className="mr-2 underline" href={page} target="_blank" rel="noreferrer">{name}</a>)}</span>
        <span>{imports.problem ?? (imports.last ? `Last imported: ${imports.last.file} (${imports.last.provider}), ${new Date(imports.last.at).toLocaleString()}` : 'No export imported yet.')}</span>
        <div><Button size="sm" variant="secondary" onClick={() => void importing(importExportFile())}>Choose an export file</Button></div>
      </div>}
      <Switch {...FEATURES.chats} checked={features.includes('chats')} onCheckedChange={(on) => toggle('chats', on)} />
      {status.screenpipe && <Alert tone="warning" title="screenpipe" data-testid="mac-screenpipe" data-reason={status.screenpipe.reason}>
        {status.screenpipe.text}
        {status.screenpipe.reason === 'not_installed' && <a className="block underline" href={SCREENPIPE_PAGE} target="_blank" rel="noreferrer">{status.screenpipe.button}</a>}
        {status.screenpipe.reason === 'not_running' && <div><Button size="sm" variant="secondary" onClick={() => void openScreenpipe().then(() => setRefused(''), (e: unknown) => setRefused(String(e)))}>{status.screenpipe.button}</Button></div>}
      </Alert>}
      {features.length > 0 && <ul className="m-0 list-disc pl-5 text-sm text-ink-soft" data-testid="mac-state">
        {(status.running ? stateLines(status.state) : [status.problem ?? 'Starting']).map((line) => <li key={line}>{line}</li>)}
      </ul>}
      {status.state?.chats?.expiredLogins?.map((provider) => <div key={provider}>{action(`Sign in to ${provider}`, { cmd: 'sign_in', provider })}</div>)}
      {(refused || status.message) && <Alert tone={refused ? 'danger' : 'neutral'} data-testid="mac-message">{refused || status.message}</Alert>}
      {settings && has('coach') && <>
        {keys(SWITCHES).map((k) => <Switch key={k} label={SWITCHES[k]} checked={shown(k, settings[k])} onCheckedChange={(on) => set(k, on)} />)}
        {(['assignmentMode', 'preset'] as const).map((k) => <Choice key={k} name={k} value={shown(k, settings[k])} onChange={(v) => set(k, v)} />)}
        <div className="grid grid-cols-2 gap-3">
          {/* A new value from the helper starts the field again; typing is sent when the field is left. */}
          {keys(LEVELS).map((k) => <Field key={`${k}-${settings[k]}`} label={LEVELS[k]}>
            <Input type="number" min={0} max={100} defaultValue={settings[k]} onBlur={(e) => { const v = e.target.valueAsNumber; if (Number.isInteger(v) && v !== settings[k]) set(k, v) }} />
          </Field>)}
        </div>
        <Field label={settings.pavlokTokenSet ? 'Pavlok cloud token (saved)' : 'Pavlok cloud token, used when Bluetooth is down'}><Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={!token} onClick={() => { setToken(''); void send({ cmd: 'set', key: 'pavlokToken', value: token }) }}>Save token</Button>
          {action('Find the wristband', { cmd: 'scan_wristband' })}
          {action('Enroll my voice', { cmd: 'enroll_voice' })}
          {action('Reset this turn', { cmd: 'reset_streak' })}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Test"><Select value={test.modality} onChange={(e) => setTest({ ...test, modality: e.target.value })} options={[{ value: 'vibe', label: 'Vibration' }, { value: 'beep', label: 'Beep' }, { value: 'zap', label: 'Shock' }]} /></Field>
          <Field label="Strength (%)"><Input type="number" min={1} max={100} value={Number.isNaN(test.intensity) ? '' : test.intensity} onChange={(e) => setTest({ ...test, intensity: e.target.valueAsNumber })} /></Field>
          {action('Test the wristband', { cmd: 'test_fire', ...test }, !(test.intensity >= 1 && test.intensity <= 100))}
        </div>
      </>}
      {settings && has('chats') && <>
        <Choice name="signInBrowser" value={shown('signInBrowser', settings.signInBrowser)} onChange={(v) => set('signInBrowser', v)} />
        <div>{action('Export chats now', { cmd: 'export_now' })}</div>
      </>}
    </Card>
  )
}

function Choice({ name, value, onChange }: { readonly name: keyof typeof CHOICES; readonly value: string | null | undefined; readonly onChange: (value: string) => void }) {
  const [label, options] = CHOICES[name]
  // Levels set one by one match no preset.
  return (
    <Field label={label}><Select value={value ?? ''} onChange={(e) => onChange(e.target.value)} data-testid={`mac-${name}`}
      options={[...(value ? [] : [{ value: '', label: 'Custom', disabled: true }]), ...Object.entries(options).map(([v, text]) => ({ value: v, label: text }))]} /></Field>
  )
}
