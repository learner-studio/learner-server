import { invoke, pickZip } from './native'
import screenpipe from './screenpipe.json'

/** The publisher's own page: Learner never installs screenpipe. */
export const SCREENPIPE_PAGE = screenpipe.page

/** Where each provider says how to request the export. */
export const EXPORT_HELP = [
  ['ChatGPT', 'https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data'],
  ['Claude', 'https://support.claude.com/en/articles/9450526-how-can-i-export-my-claude-data'],
] as const
export const IMPORT = { label: 'Import my ChatGPT and Claude data exports', description: 'You request the export from each; when its zip arrives in Downloads, the app imports it once and sends the chats to your server. No browser and no sign-in.' }
/** Said wherever the hourly fetch can be switched on. */
export const FETCH_RISK = "Signs in to ChatGPT and Claude as you, with cookies copied from your browser and kept in ~/.ai-vault. Automated access is against both providers' consumer terms, so your accounts are at your own risk."

export const FEATURES = {
  coach: { label: 'Coach my talk time', description: 'Needs screenpipe, which you install yourself. Uses the microphone, and Bluetooth for a Pavlok wristband.' },
  capture: { label: 'Keep screenpipe recording', description: 'Needs screenpipe, which you install yourself. Watches it and restarts lost audio devices.' },
  chats: { label: 'Also fetch new chats every hour with my browser sign-in', description: FETCH_RISK },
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
/** The export import (src-tauri/src/imports.rs): not the helper's, so it has its own switch. */
export interface ChatImports { on: boolean; imported: number; last: { file: string; provider: string; at: string } | null; problem: string | null }
export const chatImports = () => invoke<ChatImports>('chat_imports_status')
export const setChatImports = (on: boolean) => invoke<void>('chat_imports_set', { on })
/** "Choose an export file": false when the chooser was closed. */
export async function importExportFile(): Promise<boolean> {
  const path = await pickZip()
  if (path) await invoke<void>('chat_imports_file', { path })
  return Boolean(path)
}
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
