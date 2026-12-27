import { invoke } from './native'
import screenpipe from './screenpipe.json'

/** The publisher's own page: Learner never installs screenpipe. */
export const SCREENPIPE_PAGE = screenpipe.page

export const FEATURES = {
  coach: { label: 'Coach my talk time', description: 'Needs screenpipe, which you install yourself. Uses the microphone, and Bluetooth for a Pavlok wristband.' },
  capture: { label: 'Keep screenpipe recording', description: 'Needs screenpipe, which you install yourself. Watches it and restarts lost audio devices.' },
  chats: { label: 'Export my ChatGPT and Claude chats every hour', description: 'Uses ai-vault and your browser sign-in.' },
} as const
export type MacFeature = keyof typeof FEATURES

/** The helper's `state` (apps/desktop/README.md, "The helper protocol"); a field that does not apply is left out. */
export interface MacSettings {
  onlyDuringCalls: boolean; wristband: boolean; keepConnected: boolean; reward: boolean; warningBeep: boolean; voiceIndicator: boolean
  assignmentMode: string; preset?: string | null; signInBrowser: string; pavlokTokenSet: boolean
  warningZap: number; warningVibe: number; hardStopZap: number; hardStopVibe: number
}
export interface MacState {
  features?: MacFeature[]
  screenpipe?: string
  capture?: { state: string; detail?: string }
  coach?: { talkSec?: number; call?: string; arm?: string; listening?: boolean; problem?: string }
  wristband?: { status: string }
  voiceId?: { status: string }
  chats?: { summary?: string; running?: boolean; expiredLogins?: string[] }
  trials?: { unsent: number; parked: number; total: number }
  settings?: MacSettings
  problems?: { source: string; text: string }[]
}
/** Why coaching and capture cannot use screenpipe (src-tauri/src/screenpipe.rs). */
export interface ScreenpipeWarning { reason: 'not_installed' | 'not_running' | 'not_reading'; text: string; button: string }
export interface MacStatus { supported: boolean; features: MacFeature[]; running: boolean; problem: string | null; message: string | null; state: MacState | null; screenpipe: ScreenpipeWarning | null }

export const macStatus = () => invoke<MacStatus>('native_status')
export const openScreenpipe = () => invoke<void>('screenpipe_open')
export const macCommand = (command: Record<string, unknown>) => invoke<void>('native_command', { command })

/** What the helper is doing, one line per part. */
export function stateLines(s: MacState | null): string[] {
  if (!s) return ['Starting']
  const { capture, coach, chats, trials } = s, lines: string[] = []
  if (capture && (s.screenpipe ?? 'ok') === 'ok') lines.push(`screenpipe: ${capture.state}${capture.detail ? ` (${capture.detail})` : ''}`)
  if (coach) lines.push(['Coach: ' + (coach.talkSec ? `talking for ${coach.talkSec} s` : coach.listening ? 'listening on the microphone' : 'timing from screenpipe'), coach.call && `in ${coach.call}`, coach.arm, coach.problem].filter(Boolean).join(' · '))
  if (s.wristband) lines.push(`Wristband: ${s.wristband.status}`)
  if (s.voiceId) lines.push(`Voice ID: ${s.voiceId.status}`)
  if (chats) lines.push(`Chat export: ${chats.running ? 'running' : chats.summary || 'not run yet'}`)
  if (trials) lines.push(`Turns: ${trials.total} recorded, ${trials.unsent} to send${trials.parked ? `, ${trials.parked} refused by the server` : ''}`)
  return [...lines, ...(s.problems ?? []).map((p) => `${p.source}: ${p.text}`)]
}
