#!/usr/bin/env bun
// A stand-in for `learner-setup` that speaks the contract the app calls it by (apps/web/src-tauri/README.md) and installs nothing.
// The e2e runner points $LEARNER_SETUP_BIN here; $FAKE_SETUP_DIR holds what it needs and what it did:
//   server.json      { serverUrl, admin }: the running throwaway server, and the headers of its admin
//   fail-<step>      the step fails with this file's text; hold-<step>: it waits while the file is there
//   left-out-<part>  the server was set up without that part
//   calls.jsonl      every call's arguments; finished.jsonl: every step that finished
// Its flags are parsed and judged by the real setup's own rules (scripts/setup.ts), so a wrong call fails here too.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { components, partId } from '../../../../scripts/components/index.js'
import { OPTIONS, conflict } from '../../../../scripts/setup.js'

// The hook installer is the real one, as in the compiled learner-setup.
if (process.argv[2] === 'hook-install') {
  process.argv.splice(2, 1)
  await (await import('../../../../clients/hook/src/install.js')).main()
  process.exit()
}
const dir = process.env.FAKE_SETUP_DIR!
const args = process.argv.slice(2)
const { serverUrl, admin } = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as { serverUrl: string; admin: Record<string, string> }
const say = (value: unknown) => console.log(JSON.stringify(value))
const note = (file: string, value: unknown) => appendFileSync(join(dir, file), `${JSON.stringify(value)}\n`)
note('calls.jsonl', args)

const STEPS = [
  { id: 'release', title: 'Get the server release', detail: 'About 220 MB.' },
  { id: 'server', title: 'Install the server', detail: 'Database, services and the admin key.' },
  { id: 'components', title: 'Install the chosen parts', detail: 'They listen on the server only.' },
]
const { json, 'approve-code': code, ...flags } = parseArgs({ args, options: { ...OPTIONS, json: { type: 'boolean' }, 'approve-code': { type: 'string' } } }).values
const problem = conflict(flags)
const installs = flags.server === 'ssh' || flags.server === 'local'
const OFFER = {
  needs: installs ? ['Linux with systemd', 'Postgres 17'] : ['its URL'], unavailable: [], grading: { requires: ['embeddings'] },
  base: installs ? { name: 'API, worker and web app', cost: '130 MB to download' } : null,
  parts: installs ? components.map((c) => ({ id: partId(c), name: c.name, cost: c.cost, needs: c.needs, without: c.without, state: flags['admin-email'] ? (existsSync(join(dir, `left-out-${partId(c)}`)) ? 'leftOut' : 'new') : undefined })) : [],
}

if (code) {
  if (problem) { console.error(problem); process.exit(1) }
  if (existsSync(join(dir, 'fail-approve'))) { console.error(readFileSync(join(dir, 'fail-approve'), 'utf8')); process.exit(1) }
  for (const action of ['look-up', 'approve']) {
    const r = await fetch(`${serverUrl}/rpc/decidePairing`, { method: 'POST', headers: { 'content-type': 'application/json', ...admin }, body: JSON.stringify({ data: { userCode: code, action } }) })
    if (!r.ok) { console.error(`the server refused the code (HTTP ${r.status})`); process.exit(1) }
  }
  note('finished.jsonl', 'approve')
} else if (json && flags['dry-run']) {
  say(problem ? { ok: false, problem, ...OFFER } : { ok: true, ...OFFER, steps: STEPS, notes: ['Your web server must pass the API URL on to 127.0.0.1:3010.'] })
} else if (json && flags.yes) {
  if (problem) { say({ event: 'result', ok: false, problem }); process.exit(1) }
  for (const { id } of STEPS) {
    say({ event: 'step', id, state: 'start' })
    say({ event: 'log', line: `${id}: working` })
    while (existsSync(join(dir, `hold-${id}`))) await Bun.sleep(100)
    if (existsSync(join(dir, `fail-${id}`))) {
      const message = readFileSync(join(dir, `fail-${id}`), 'utf8')
      say({ event: 'step', id, state: 'failed', message })
      say({ event: 'result', ok: false, problem: message })
      process.exit(1)
    }
    note('finished.jsonl', id)
    say({ event: 'step', id, state: 'done' })
  }
  say({ event: 'result', ok: true, serverUrl })
} else {
  console.error('the app calls setup with --json and --dry-run or --yes, or with --approve-code')
  process.exit(2)
}
