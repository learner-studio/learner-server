// The routes callers outside Learner's own clients use. Data is the merge of query, JSON body and path
// params. Every other function is reached through Pikku's POST /rpc/:rpcName (scaffold `rpc`).
import { wireHTTP } from '#pikku/http'
import { learnerHealth } from '../functions/health.function.js'
import { receiveReadAiWebhook } from '../functions/learning/readai-webhook.function.js'

wireHTTP({ method: 'get', route: '/api/health', auth: false, func: learnerHealth })
wireHTTP({ method: 'post', route: '/api/webhooks/readai/:token', auth: false, func: receiveReadAiWebhook })
