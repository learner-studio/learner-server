#!/usr/bin/env bun
// Which Learner the hook talks to: `dev` is the person's usual server and real data, `rc` is the
// release candidate. See the README.
//   bun run hook:target status
//   bun run hook:target rc --session <id>   one chat only, before or while it works
//   bun run hook:target <dev|rc>            every chat with no choice of its own
import { choices, chooseTarget, connection, inChat, paths, targetOf } from './config.js'

const usage = 'Use: bun run hook:target <dev|rc> [--session <id>] or bun run hook:target status'

try {
  const [what, option, session, ...more] = process.argv.slice(2)
  const known = ['dev', 'rc', 'status'].includes(what ?? '')
  const forOne = option === '--session' && session
  if (!known || (option && !forOne) || more.length) throw new Error(usage)
  if (what !== 'status') chooseTarget(what!, session)
  // The environment's override is one process's, not a choice: status shows what is written.
  delete process.env.LEARNER_HOOK_TARGET
  delete process.env.CLAUDE_CODE_SESSION_ID
  const where = () => connection().then((found) => found.serverUrl, () => `not set up: ${paths.rcConfig}`)
  if (session) {
    inChat(session)
    console.log(`Chat ${session}: ${targetOf([session])} (${await where()})`)
  } else {
    const { everyChat, chats } = choices()
    console.log(`Every other chat: ${everyChat} (${await where()})`)
    for (const [id, target] of Object.entries(chats)) console.log(`Chat ${id}: ${target}`)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
