import { useQuery } from '@tanstack/react-query'
import { inApp, invoke, startPairing, type AppView } from './native'

export type Screen = 'server' | 'details' | 'machine' | 'review' | 'pair' | 'done'
export interface Answers {
  server: 'ssh' | 'existing' | 'local'
  sshHost: string; adminEmail: string; publicUrl: string; existingUrl: string; grading: boolean
  /** Ids of the optional parts left out. */
  without: string[]
  deviceName: string; hookClaude: boolean; hookAgy: boolean; uploader: boolean; coaching: boolean; chatImports: boolean; chats: boolean
}
export interface Step { id: string; title: string; detail: string; state: '' | 'start' | 'done' | 'failed'; message: string }
/** A part of the server, as the setup tool describes it. `without`: what stops working. */
export interface Part { id: string; name: string; cost: string; needs: string; without: string }
/** What one choice of server takes: `needs` first, `base` always installed, `parts` unless left out, `unavailable` never. */
export interface Offer { needs: string[]; base: Part | null; parts: Part[]; unavailable: Part[]; grading: { requires: string[] } }
/** The setup wizard as the Rust side holds it (wizard.rs): it saves the answers and calls `learner-setup`. */
export interface Setup {
  screen: Screen
  answers: Answers
  os: string
  helperBlocked: string | null
  /** The release candidate: it pairs with a server that exists and sends nothing of this machine's by itself. `helperBlocked` then says so. */
  candidate: boolean
  installed: boolean
  /** Ids of the parts this server was set up without, once it has answered. */
  leftOut: string[]
  /** null: still asking the setup tool. */
  offers: Record<Answers['server'], Offer> | null
  work: { state: '' | 'loading' | 'ready' | 'blocked' | 'running' | 'failed' | 'done'; steps: Step[]; notes: string[]; problem: string; log: string[] }
  /** What the two chat choices need on this Mac, each with its full text (`chat-browser`: only the hourly fetch); empty elsewhere. */
  chatTools: Step[]
  afterwards: string[]
  approval: { state: '' | 'running' | 'done' | 'failed'; message: string }
}

/** Under `app-view`, which the shell keeps when it drops the old server's answers: losing this one would unmount the shell. */
export const SETUP_KEY = ['app-view', 'setup']
export const useSetup = () => useQuery({
  queryKey: SETUP_KEY, enabled: inApp, refetchInterval: 500, retry: false,
  queryFn: async () => { const [setup, pairing] = await Promise.all([invoke<Setup>('wizard_view'), invoke<AppView>('view')]); return { setup, pairing } },
})
export const setupNext = (answers: Answers) => invoke<void>('wizard_next', { answers })
export const setupDo = (action: 'back' | 'run' | 'restart' | 'cancel' | 'plan' | 'approve') => invoke<void>('wizard_do', { action })
export const pairWith = startPairing

/** What Next does on the review screen, and what it says. */
export function reviewButton({ work, answers }: Setup): { label: string; action: 'plan' | 'run'; busy: boolean } {
  const label = { blocked: 'Try again', failed: 'Try again', running: 'Installing…' }[work.state as string] ?? (answers.server === 'existing' && !answers.chatImports && !answers.chats ? 'Connect' : 'Install now')
  return { label, action: work.state === 'blocked' ? 'plan' : 'run', busy: work.state === 'loading' || work.state === 'running' }
}

/** Why background grading cannot be on, or undefined (wizard.rs, `can_grade`). */
export function gradingBlocked({ offers }: Pick<Setup, 'offers'>, a: Answers): string | undefined {
  const offer = offers?.[a.server], name = (id: string) => [...(offer?.parts ?? []), ...(offer?.unavailable ?? [])].find((p) => p.id === id)?.name ?? id
  for (const id of offer?.grading.requires ?? []) {
    if (!offer!.parts.some((p) => p.id === id)) return `Needs ${name(id)}, which this server cannot have.`
    if (a.without.includes(id)) return `Needs ${name(id)}, which you left out above.`
  }
  return undefined
}
export const thisMachine = ({ os }: Pick<Setup, 'os'>) => (os === 'macos' ? 'this Mac' : 'this computer')

/** What is about to happen, in one paragraph, before anything changes. */
export function reviewSummary({ answers: a, installed, os, offers }: Setup): string {
  if (a.server === 'existing') return `This machine will connect to ${a.existingUrl}. Nothing is installed on the server.${a.chatImports || a.chats ? ' On this Mac, setup installs what your chat choices need.' : ''}`
  const where = a.server === 'ssh' ? `on ${a.sshHost}, over SSH` : `on ${thisMachine({ os })}`
  const names = (word: string, which: (p: Part) => boolean) => { const some = (offers?.[a.server].parts ?? []).filter(which).map((p) => p.name); return some.length ? `, ${word} ${some.join(' and ')}` : '' }
  return `The server will be installed ${where}${names('with', (p) => !a.without.includes(p.id))}${names('without', (p) => a.without.includes(p.id))}. Its admin is ${a.adminEmail}; background grading is ${a.grading ? 'on' : 'off'}. ${installed ? 'It was installed already; starting again changes only what is missing.' : 'Nothing has changed yet.'}`
}
