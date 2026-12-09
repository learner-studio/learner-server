import { constants } from 'node:fs'
import { lstat, open, readdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CompleteAgyLearningTurnInput } from '@learner/contract'
import { sql, type Kysely } from 'kysely'
import type { z } from 'zod'
import type { DB } from '../../types/db.types.js'

/** One authenticated RPC and one same-UID worker replay share the same write. */
export async function saveAgyCompletion(db: Kysely<DB>, input: z.infer<typeof CompleteAgyLearningTurnInput>) {
  const { sessionId, turnId, promptStep, promptSha256, finalStep, finalSha256 } = input
  const inserted = await sql`INSERT INTO learning_agy_hook_turns (session_id,turn_id,prompt_step,prompt_sha256,final_step,final_sha256)
    VALUES (${sessionId}::uuid,${turnId}::uuid,${promptStep},${promptSha256},${finalStep},${finalSha256})
    ON CONFLICT (session_id,turn_id) DO NOTHING RETURNING turn_id`.execute(db)
  if (inserted.rows.length) return true
  const replay = await sql`SELECT turn_id FROM learning_agy_hook_turns
    WHERE session_id=${sessionId}::uuid AND turn_id=${turnId}::uuid
      AND prompt_step=${promptStep} AND prompt_sha256=${promptSha256}
      AND final_step=${finalStep} AND final_sha256=${finalSha256}`.execute(db)
  return replay.rows.length > 0
}

/** The local hook and worker run as the same user. Read only their private,
 * UUID-keyed completion outbox. The archive still verifies the actual native
 * prompt/final and their text before it publishes either side for grading. */
export async function replayLocalAgyCompletions(db: Kysely<DB>, dir = join(homedir(), '.claude', 'learner-hook-traces')) {
  const uid = process.getuid?.()
  if (uid === undefined) return
  const directory = await lstat(dir).catch(() => null)
  if (!directory?.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) return
  const files = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  let completed = 0
  for (const file of files) {
    if (completed >= 24) break
    if (!file.isFile() || !file.name.endsWith('.agy.pending')) continue
    const path = join(dir, file.name)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
    if (!handle) continue
    try {
      const mode = await handle.stat()
      if (!mode.isFile() || mode.uid !== uid || (mode.mode & 0o077) !== 0 || mode.size > 4096) continue
      const value = await handle.readFile('utf8').then(text => JSON.parse(text)).catch(() => null)
      const parsed = CompleteAgyLearningTurnInput.safeParse(value)
      if (!parsed.success || file.name !== `${parsed.data.sessionId}.${parsed.data.turnId}.agy.pending`) continue
      if (await saveAgyCompletion(db, parsed.data)) {
        completed++
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    } finally { await handle.close() }
  }
}
