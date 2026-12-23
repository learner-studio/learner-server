import { pikkuFunc } from '#pikku/function'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { GetConversationHistoryInput, GetConversationHistoryOutput, readConversationHistory } from '@learner/core/functions/learning/get-conversation-history.js'
export * from '@learner/core/functions/learning/get-conversation-history.js'

export const getConversationHistory = pikkuFunc({
  title: 'Get Conversation History',
  description: 'Read the latest completed local Google/Antigravity, Anthropic/Claude, OpenAI/Codex, and optional remote conversation exchanges for debugging.',
  expose: true,
  readonly: true,
  input: GetConversationHistoryInput,
  output: GetConversationHistoryOutput,
  func: async (_services, { limit, conceptId }) => {
    assertLearningLocalMvpEnabled()
    return readConversationHistory(typeof limit === 'string' ? Number(limit) : (limit ?? 50), conceptId)
  },
})
