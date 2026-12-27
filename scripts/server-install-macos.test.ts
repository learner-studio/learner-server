import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SERVICE_SCRIPT } from './components/launchd.js'

test('the launchd service gives the server its env files as they stand: nothing expanded, quotes around a value dropped', () => {
  const home = mkdtempSync(join(tmpdir(), 'learner mac ')), app = join(home, 'Application Support')
  try {
    for (const dir of [join(app, 'current'), join(home, 'Library/Logs/Learner')]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(app, 'learner-service'), SERVICE_SCRIPT, { mode: 0o755 })
    writeFileSync(join(app, 'db.env'), 'DATABASE_URL=postgres://u:p$HOME`id`@h/db?a=b&c=d\n')
    writeFileSync(join(app, 'learner.env'), '# a comment\nA_QUOTED="two words"\nnot a setting\nBAD-KEY=1\nLAST=no newline')
    writeFileSync(join(app, 'current/learner'), '#!/bin/sh\nprintf "%s\\n" "$DATABASE_URL" "$A_QUOTED" "$LAST"\n', { mode: 0o755 })
    const run = Bun.spawnSync([join(app, 'learner-service'), 'api', 'db.env learner.env absent.env', './current/learner'], { cwd: app, env: { HOME: home, PATH: process.env.PATH! } })
    expect(run.exitCode).toBe(0)
    expect(Bun.spawnSync(['cat', join(home, 'Library/Logs/Learner/api.log')]).stdout.toString()).toBe('postgres://u:p$HOME`id`@h/db?a=b&c=d\ntwo words\nno newline\n')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
