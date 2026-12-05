import { test, expect } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const field = (tag: number, value: string | Buffer) => {
  const bytes = Buffer.from(value)
  const key = tag * 8 + 2
  return Buffer.concat([Buffer.from(key < 128 ? [key] : [(key & 127) | 128, key >> 7]), Buffer.from([bytes.length]), bytes])
}

test('recognizes AGY plan-mode toggles only after the native prompt matches and never attests a toggle response', async () => {
  const home = await mkdtemp(join(tmpdir(), 'learner-agy-toggle-test-'))
  try {
    const conversationId = randomUUID()
    const directory = join(home, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(directory, { recursive: true })
    const database = new DatabaseSync(join(directory, `${conversationId}.db`))
    const read = (input: string, initialNumSteps: number) => {
      // Bun takes its home directory from the environment at process start.
      const probe = Bun.spawnSync([process.execPath, '-e', `
        import { readAgyCompletion, readAgyPrompt } from './agy.ts'
        const { sessionId, input, initialNumSteps } = JSON.parse(Bun.env.AGY_TEST_INPUT)
        console.log(JSON.stringify({ prompt: readAgyPrompt(sessionId, initialNumSteps, input), completion: readAgyCompletion(sessionId, input) }))
      `], { cwd: import.meta.dir, env: { HOME: home, AGY_TEST_INPUT: JSON.stringify({ sessionId: conversationId, input, initialNumSteps }) } })
      if (probe.exitCode) throw new Error(probe.stderr.toString())
      return JSON.parse(probe.stdout.toString())
    }
    const turn = (index: number, prompt: string) => {
      const turnId = randomUUID()
      const insert = database.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, ?)')
      insert.run(index, 14, field(12, turnId), field(19, field(2, prompt)))
      insert.run(index + 1, 15, field(12, turnId), field(20, field(1, 'Done.')))
      return turnId
    }
    try {
      database.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, has_subtrajectory integer, metadata blob, step_payload blob)')
      const ordinary = '/plan Explain why a cache might go stale.'
      const normalId = turn(0, ordinary)
      expect(read(ordinary, 1)).toMatchObject({
        prompt: { turnId: normalId, toggle: null, text: ordinary }, completion: { turnId: normalId },
      })

      const off = '/plan $learner-off'
      expect(read(off, 3).completion).toBeNull() // Stop raced ahead of the newer SQLite snapshot.
      const offId = turn(2, off)
      expect(read('$learner-off', 3).prompt).toBeNull()
      expect(read(off, 3)).toMatchObject({
        prompt: { turnId: offId, toggle: 'off', text: off }, completion: null,
      })

      const on = '/plan $learner-on'
      const onId = turn(4, on)
      expect(read(on, 5)).toMatchObject({
        prompt: { turnId: onId, toggle: 'on', text: on }, completion: null,
      })
    } finally { database.close() }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
