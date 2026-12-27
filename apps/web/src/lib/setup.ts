import { invoke } from '@tauri-apps/api/core'
import { useQuery } from '@tanstack/react-query'

/** True in the Learner app, which bundles this same build; false in a browser. */
export const inApp = '__TAURI_INTERNALS__' in globalThis

export type Screen = 'server' | 'details' | 'machine' | 'review' | 'pair' | 'done'
export interface Answers {
  server: 'ssh' | 'existing' | 'local'
  sshHost: string; adminEmail: string; publicUrl: string; existingUrl: string; grading: boolean
  deviceName: string; hookClaude: boolean; hookAgy: boolean; uploader: boolean; coaching: boolean
}
export interface Step { id: string; title: string; detail: string; state: '' | 'start' | 'done' | 'failed'; message: string }
/** The setup wizard as the Rust side holds it (wizard.rs): it saves the answers and calls `learner-setup`. */
export interface Setup {
  screen: Screen
  answers: Answers
  os: string
  localBlocked: string | null
  coachingBlocked: string | null
  installed: boolean
  work: { state: '' | 'loading' | 'ready' | 'blocked' | 'running' | 'failed' | 'done'; steps: Step[]; notes: string[]; problem: string; log: string[] }
  afterwards: string[]
  approval: { state: '' | 'running' | 'done' | 'failed'; message: string }
}
/** The part of the app's View that pairing shows. */
export interface Pairing { apiUrl: string; clientId: string; pairState: string; pairMessage: string; userCode: string | null; verifyUrl: string | null; paired: boolean }

export const useSetup = () => useQuery({
  queryKey: ['app-setup'], enabled: inApp, refetchInterval: 500, retry: false,
  queryFn: async () => { const [setup, pairing] = await Promise.all([invoke<Setup>('wizard_view'), invoke<Pairing>('view')]); return { setup, pairing } },
})
export const setupNext = (answers: Answers) => invoke<void>('wizard_next', { answers })
export const setupDo = (action: 'back' | 'run' | 'restart' | 'cancel' | 'plan' | 'approve') => invoke<void>('wizard_do', { action })
export const pairWith = (apiUrl: string, clientId: string) => invoke<void>('start_pairing', { apiUrl, clientId })

/** What Next does on the review screen, and what it says. */
export function reviewButton({ work, answers }: Setup): { label: string; action: 'plan' | 'run'; busy: boolean } {
  const label = { blocked: 'Try again', failed: 'Try again', running: 'Installing…' }[work.state as string] ?? (answers.server === 'existing' ? 'Connect' : 'Install now')
  return { label, action: work.state === 'blocked' ? 'plan' : 'run', busy: work.state === 'loading' || work.state === 'running' }
}

/** What is about to happen, in one paragraph, before anything changes. */
export function reviewSummary({ answers: a, installed }: Setup): string {
  if (a.server === 'existing') return `This machine will connect to ${a.existingUrl}. Nothing is installed on the server.`
  const where = a.server === 'ssh' ? `on ${a.sshHost}, over SSH` : 'on this computer'
  return `The server will be installed ${where}, with Hindsight and GrowthBook. Its admin is ${a.adminEmail}; background grading is ${a.grading ? 'on' : 'off'}. ${installed ? 'It was installed already; starting again changes only what is missing.' : 'Nothing has changed yet.'}`
}
