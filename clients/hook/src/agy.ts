import { readFile, readlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseLearnerToggle } from '@learner/contract'
import { decodeAgyNativeStep } from '@learner/contract/learning/agy-native-step.js'
import { z } from 'zod'

export const AgyHookEvent = z.object({
  hookEventName: z.enum(['SessionStart', 'PreInvocation', 'Stop']),
  conversationId: z.string().uuid(),
  rootConversationId: z.string().uuid(),
  lastUserInput: z.string().optional(),
  invocationNum: z.number().int().nonnegative().optional(),
  initialNumSteps: z.number().int().positive().optional(),
  terminationReason: z.string().optional(),
  fullyIdle: z.boolean().optional(),
})

/** A user-role message also appears in print/ACP automation. Only accept the local interactive CLI. */
export async function interactiveAgyAncestor() {
  let pid = process.ppid
  for (let depth = 0; pid > 1 && depth < 8; depth++) {
    try {
      const [executable, stat] = await Promise.all([readlink(`/proc/${pid}/exe`), readFile(`/proc/${pid}/stat`, 'utf8')])
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (basename(executable) === 'agy') {
        if (!fields[4] || fields[4] === '0') return null
        const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').slice(1)
        if (argv.some(arg => /^(?:acp|remote-control|--?(?:p|i|print|prompt|prompt-interactive|input-format|output-format|remote-control|remote-agent))(?:=|$)/.test(arg))) return null
        return `${pid}:${fields[19]}` // PID plus Linux process start time.
      }
      pid = Number(fields[1])
    } catch { return null }
  }
  return null
}

type AgyRow = { idx: number; step_type: number; status: number; has_subtrajectory: number; metadata: Uint8Array | null; step_payload: Uint8Array | null }

function readSteps(sessionId: string, index?: number) {
  // Hook inputs may supply an arbitrary transcriptPath. Read just the pinned
  // CLI conversation database, with a UUID validated by AgyHookEvent above.
  const path = join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const from = 'SELECT idx,step_type,status,has_subtrajectory,metadata,step_payload FROM steps'
    const rows = (index === undefined
      ? db.prepare(`${from} WHERE idx IN (SELECT max(idx) FROM steps WHERE step_type IN (14, 15) GROUP BY step_type)`).all()
      : db.prepare(`${from} WHERE step_type=14 AND idx=?`).all(index)) as AgyRow[]
    return rows.flatMap(row => {
      if (row.status !== 3 || row.has_subtrajectory) return []
      const { turnId, text } = decodeAgyNativeStep(row.step_type, row.step_payload, row.metadata)
      const id = z.string().uuid().safeParse(turnId)
      return id.success && text ? [{ index: row.idx, type: row.step_type, turnId: id.data, text }] : []
    })
  } catch { return [] }
  finally { db?.close() }
}

/** Plan mode adds one literal prefix to both the native input and its transcript.
 * Ignore it only for control recognition; never rewrite a message sent to Learner. */
const agyToggle = (nativeText: string) => parseLearnerToggle(nativeText.replace(/^\/plan /, ''))

export function readAgyPrompt(sessionId: string, initialNumSteps: number, prompt: string) {
  const [step] = readSteps(sessionId, initialNumSteps - 1)
  return step?.text === prompt ? { ...step, toggle: agyToggle(step.text) } : null
}

export function readAgyCompletion(sessionId: string, lastUserInput: string) {
  const steps = readSteps(sessionId)
  const prompt = steps.find(step => step.type === 14)
  const final = steps.find(step => step.type === 15)
  if (!prompt || prompt.text !== lastUserInput || agyToggle(prompt.text) || !final || final.turnId !== prompt.turnId || final.index <= prompt.index) return null
  return { turnId: prompt.turnId, promptStep: prompt.index, promptSha256: createHash('sha256').update(prompt.text).digest('hex'),
    finalStep: final.index, finalSha256: createHash('sha256').update(final.text).digest('hex') }
}
