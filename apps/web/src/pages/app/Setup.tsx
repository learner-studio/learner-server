import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Field, Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { pairWith, reviewButton, reviewSummary, serverOnMac, SETUP_KEY, setupDo, setupNext, useSetup, type Answers, type Setup } from '../../lib/setup'
import type { AppView } from '../../lib/native'

const SCREENS = ['server', 'details', 'machine', 'review', 'pair']
const TITLE = { server: 'Where is your Learner server?', details: 'About the server', machine: 'What should run on this machine?', review: 'Check, then start', pair: 'Pair with the server', done: '' }
const WORK: Record<string, string> = {
  loading: 'Looking at what has to be done…', blocked: 'Setup cannot start yet.', running: 'Working. This can take a few minutes; you can close the window.',
  failed: 'Fix the problem below, then try again: finished steps are not repeated.',
}
const STEP = { '': '', start: 'working', done: 'done', failed: 'failed' }
const PAIRING: Record<string, string> = {
  checking: 'Checking the server…', waiting: 'Waiting for approval…', exchanging: 'Approved. Finishing…', denied: 'Denied', expired: 'The code expired', error: 'Pairing stopped',
}
const Hint = ({ children }: { readonly children: ReactNode }) => <p className="m-0 text-xs text-ink-soft">{children}</p>

type Edit = { readonly a: Answers; readonly set: (change: Partial<Answers>) => void }

function ServerScreen({ a, set, setup }: Edit & { readonly setup: Setup }) {
  const choices = [
    { value: 'ssh', title: 'On a Linux machine, over SSH', note: 'The app installs the server there for you.' },
    { value: 'existing', title: 'It already runs', note: 'You enter its URL and the app connects.' },
    { value: 'local', title: setup.os === 'macos' ? 'On this Mac' : 'On this computer', note: setup.os === 'macos' ? 'The app installs the server here, for you only. Needs Apple silicon.' : 'The app installs the server here.' },
  ] as const
  return (<>
    <p className="m-0 text-sm text-ink-soft">The server keeps your sessions and works out what you have learned. This app connects to it.</p>
    {choices.map((c) => (
      <label key={c.value} className="flex cursor-pointer items-start gap-3 rounded-xl border border-glass-border bg-glass p-3 has-checked:border-accent">
        <input type="radio" name="server" className="mt-1" checked={a.server === c.value} onChange={() => set({ server: c.value })} data-testid={`setup-server-${c.value}`} />
        <span className="text-sm"><strong className="block">{c.title}</strong><span className="text-xs text-ink-soft" data-testid={`setup-server-${c.value}-note`}>{c.note}</span></span>
      </label>
    ))}
  </>)
}

function DetailsScreen({ a, set, setup }: Edit & { readonly setup: Setup }) {
  if (a.server === 'existing') return (<>
    <Field label="API URL"><Input type="url" value={a.existingUrl} spellCheck={false} autoComplete="off" placeholder="https://learner.example.org/learner-api" onChange={(e) => set({ existingUrl: e.target.value })} data-testid="setup-existing-url" /></Field>
    <Hint>The app checks that a Learner server answers there. Nothing is installed on it.</Hint>
  </>)
  const ssh = a.server === 'ssh', mac = serverOnMac(setup, a)
  return (<>
    <p className="m-0 text-sm text-ink-soft" data-testid="setup-includes">The install is the API, the worker and the web app{setup.parts?.length ? ', and the parts you leave on below. Only what is on is downloaded.' : '.'}</p>
    {!setup.parts && <Hint>Looking at which optional parts this server can have…</Hint>}
    {setup.parts?.map((p) => (
      <Switch key={p.id} label={p.name} description={<><span className="block">Takes {p.cost}.</span><span className="block">Not available without it: {p.without}</span></>} checked={!a.without.includes(p.id)}
        onCheckedChange={(on) => set({ without: on ? a.without.filter((id) => id !== p.id) : [...a.without, p.id] })} />
    ))}
    {ssh && <>
      <Field label="SSH host"><Input value={a.sshHost} spellCheck={false} autoComplete="off" placeholder="me@server.example.org" onChange={(e) => set({ sshHost: e.target.value })} data-testid="setup-ssh-host" /></Field>
      <Hint>As you would type it after ssh. It must connect with your key, without asking for a password.</Hint>
    </>}
    <Hint>{mac ? 'It needs Apple silicon and Postgres 17; without Postgres, the install gets it with Homebrew. It runs as you, starts at each login, and asks for no password.' : 'The machine needs systemd, Postgres 17, and root or sudo without a password.'}</Hint>
    <Field label="Admin email"><Input type="email" value={a.adminEmail} autoComplete="off" placeholder="you@example.org" onChange={(e) => set({ adminEmail: e.target.value })} data-testid="setup-admin-email" /></Field>
    <Hint>Who owns the server and approves new devices.</Hint>
    {ssh && <>
      <Field label="API URL"><Input type="url" value={a.publicUrl} spellCheck={false} autoComplete="off" placeholder="https://learner.example.org/learner-api" onChange={(e) => set({ publicUrl: e.target.value })} data-testid="setup-public-url" /></Field>
      <Hint>Where this app will reach the server. Your own web server there must pass it on; the review shows what the install does not do.</Hint>
    </>}
    <Switch label="Grade past sessions in the background" description="Uses the Codex or Claude quota of the server's user. Off: only live feedback." checked={a.grading} onCheckedChange={(grading) => set({ grading })} />
  </>)
}

function MachineScreen({ a, set, setup }: Edit & { readonly setup: Setup }) {
  return (<>
    <Field label="Name of this machine"><Input value={a.deviceName} spellCheck={false} autoComplete="off" onChange={(e) => set({ deviceName: e.target.value })} data-testid="setup-device-name" /></Field>
    <Hint>How the server lists it. Lowercase letters, digits and dashes.</Hint>
    <Switch label="Live feedback in Claude Code" checked={a.hookClaude} onCheckedChange={(hookClaude) => set({ hookClaude })} />
    <Switch label="Live feedback in Antigravity CLI" checked={a.hookAgy} onCheckedChange={(hookAgy) => set({ hookAgy })} />
    {a.server !== 'local' && <Switch label="Send Claude and Codex sessions to the server" description="The server needs them to see what you learned. They go only to your server." checked={a.uploader} onCheckedChange={(uploader) => set({ uploader })} />}
    {setup.os === 'macos' && <Switch label="Coaching while you talk" description={setup.coachingBlocked ?? 'Times how long you talk without a pause and cues you at 30 and 60 seconds. macOS asks to use the microphone. You can turn it off in Settings.'} disabled={Boolean(setup.coachingBlocked)} checked={a.coaching} onCheckedChange={(coaching) => set({ coaching })} />}
  </>)
}

function ReviewScreen({ setup }: { readonly setup: Setup }) {
  const { work, afterwards } = setup
  const underway = work.state === 'running' || work.state === 'failed'
  return (<>
    {!underway && <p className="m-0 text-sm" data-testid="setup-summary">{reviewSummary(setup)}</p>}
    <p className="m-0 text-sm text-ink-soft" role="status" data-testid="setup-work" data-state={work.state}>{WORK[work.state] ?? ''}</p>
    {work.steps.length > 0 && <ol className="m-0 flex list-decimal flex-col gap-2 pl-5 text-sm">
      {work.steps.map((s) => (
        <li key={s.id} data-testid="setup-step" data-step-id={s.id} data-state={s.state}>
          <strong>{s.title}</strong>{s.state && <span className="text-ink-soft"> ({STEP[s.state]})</span>}
          {s.detail && <span className="block text-xs text-ink-soft">{s.detail}</span>}
          {s.message && s.message !== work.problem && <span className="block text-xs text-ink-soft">{s.message}</span>}
        </li>
      ))}
    </ol>}
    {work.problem && <Alert tone="danger" title="What went wrong" data-testid="setup-problem">{work.problem}</Alert>}
    {work.notes.length > 0 && <Alert tone="neutral" title="Good to know"><ul className="m-0 list-disc pl-5">{work.notes.map((n) => <li key={n}>{n}</li>)}</ul></Alert>}
    <div className="text-sm"><strong>{setup.answers.server === 'existing' ? 'The app will' : 'Then the app will'}</strong><ul className="m-0 list-disc pl-5">{afterwards.map((t) => <li key={t}>{t}</li>)}</ul></div>
    {work.log.length > 0 && <details className="text-xs"><summary>Details</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap" data-testid="setup-log">{work.log.join('\n')}</pre></details>}
  </>)
}

function PairScreen({ setup, pairing, act }: { readonly setup: Setup; readonly pairing: AppView; readonly act: (work: Promise<void>) => void }) {
  const failed = setup.approval.state === 'failed'
  return (<>
    {!failed && <p className="m-0 text-sm">{setup.installed ? 'The app approves its own code on the server you just installed. You do not have to do anything.' : "Open the address below in a browser, sign in as the server's admin and approve this code. The app goes on by itself."}</p>}
    {pairing.userCode && <Alert tone="neutral" title="Code">
      <strong className="block font-mono text-2xl tracking-widest select-all" data-testid="setup-user-code">{pairing.userCode}</strong>
      {pairing.verifyUrl && <span className="font-mono text-xs break-all select-all" data-testid="setup-verify-url">{pairing.verifyUrl}</span>}
    </Alert>}
    {failed && pairing.userCode && <Alert tone="warning" title="The app could not approve the code itself">
      {setup.approval.message}. Try again, or open the address above and approve it as the admin.
      <div className="mt-2"><Button size="sm" variant="secondary" onClick={() => act(setupDo('approve'))} data-testid="setup-approve">Approve again</Button></div>
    </Alert>}
    <p className="m-0 text-sm text-ink-soft" role="status" data-testid="setup-pairing" data-state={pairing.pairState}>{PAIRING[pairing.pairState] ?? ''}{pairing.pairMessage && ` ${pairing.pairMessage}`}</p>
    <div><Button size="sm" variant="secondary" disabled={['checking', 'exchanging'].includes(pairing.pairState)} onClick={() => act(pairWith(pairing.apiUrl, pairing.clientId))} data-testid="setup-pair">Get a new code</Button></div>
  </>)
}

/** The first-run setup: one choice per screen, a review before anything changes, then pairing. */
function Wizard({ setup, pairing }: { readonly setup: Setup; readonly pairing: AppView }) {
  const queryClient = useQueryClient()
  const [edits, setEdits] = useState<Partial<Answers>>({})
  const [error, setError] = useState<string | null>(null)
  const a = { ...setup.answers, ...edits }
  const set = (change: Partial<Answers>) => { setError(null); setEdits((e) => ({ ...e, ...change })) }
  const act = (work: Promise<void>) => { setError(null); work.catch((e: unknown) => setError(String(e))).finally(() => queryClient.invalidateQueries({ queryKey: SETUP_KEY })) }
  const { screen } = setup, review = reviewButton(setup)
  const held = setup.work.state === 'running' || pairing.pairState === 'exchanging'
  const next = () => act(screen === 'review' ? setupDo(review.action) : setupNext(a))
  return (
    <form className="mx-auto flex w-full max-w-lg flex-col gap-3 p-6" data-testid="setup" data-screen={screen} onSubmit={(e) => { e.preventDefault(); if (screen !== 'pair' && !(screen === 'review' && review.busy)) next() }}>
      <span className="text-xs text-ink-soft">Step {SCREENS.indexOf(screen) + 1} of {SCREENS.length}</span>
      <h1 className="m-0 text-xl font-semibold">{screen === 'review' && setup.work.state === 'running' ? 'Installing the server' : screen === 'review' && setup.work.state === 'failed' ? 'Setup stopped' : TITLE[screen]}</h1>
      <Card inset className="flex flex-col gap-3">
        {screen === 'server' && <ServerScreen a={a} set={set} setup={setup} />}
        {screen === 'details' && <DetailsScreen a={a} set={set} setup={setup} />}
        {screen === 'machine' && <MachineScreen a={a} set={set} setup={setup} />}
        {screen === 'review' && <ReviewScreen setup={setup} />}
        {screen === 'pair' && <PairScreen setup={setup} pairing={pairing} act={act} />}
      </Card>
      {error && <Alert tone="danger" data-testid="setup-error">{error}</Alert>}
      <div className="flex gap-2">
        {screen !== 'server' && <Button size="md" variant="secondary" disabled={held} onClick={() => act(setupDo('back'))} data-testid="setup-back">Back</Button>}
        {pairing.paired && <Button size="md" variant="secondary" disabled={held} onClick={() => act(setupDo('cancel'))} data-testid="setup-cancel">Cancel</Button>}
        {screen !== 'pair' && <Button type="submit" size="md" className="ml-auto" disabled={screen === 'review' && review.busy} data-testid="setup-next">{screen === 'review' ? review.label : 'Next'}</Button>}
      </div>
    </form>
  )
}

/** In the app: the wizard until setup is over, then `children`. */
export function SetupGate({ children }: { readonly children: ReactNode }) {
  const { data, error } = useSetup()
  if (error) return <div className="p-6"><Alert tone="danger" title="The app cannot read its setup">{String(error)}</Alert></div>
  if (!data) return null
  // A new screen starts from the saved answers.
  return data.setup.screen === 'done' ? children : <Wizard key={data.setup.screen} setup={data.setup} pairing={data.pairing} />
}

export const RunSetupAgain = () => <Button size="sm" variant="secondary" onClick={() => void setupDo('restart')} data-testid="setup-again">Run setup again</Button>
