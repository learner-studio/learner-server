// The routes callers outside Learner's own clients use. Data is the merge of query, JSON body and path
// params. Every other function is reached through Pikku's POST /rpc/:rpcName (scaffold `rpc`).
import { wireHTTP } from '#pikku/http'
import { learnerHealth } from '../functions/health.function.js'
import { hindsightAgyOpenAIChat } from '../functions/learning/hindsight-agy-openai-bridge.function.js'
import { receiveReadAiWebhook } from '../functions/learning/readai-webhook.function.js'
import { receiveLearningHook } from '../functions/learning/receive-learning-hook.function.js'
import { requireApiKey } from '../middleware/require-api-key.middleware.js'

wireHTTP({ method: 'get', route: '/api/health', auth: false, func: learnerHealth })
wireHTTP({ method: 'post', route: '/api/learning/hooks/:provider', auth: false, func: receiveLearningHook })
wireHTTP({ method: 'post', route: '/api/webhooks/readai/:token', auth: false, func: receiveReadAiWebhook })
wireHTTP({ method: 'post', route: '/api/internal/hindsight/v1/chat/completions', middleware: [requireApiKey], func: hindsightAgyOpenAIChat })
