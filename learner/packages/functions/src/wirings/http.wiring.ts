// Learner's REST routes (paths, methods and auth kept from the previous host). Data is the merge of query, JSON
// body and path params. Every other function is reached through Pikku's POST /rpc/:rpcName (scaffold `rpc`).
import { wireHTTP } from '#pikku/http'
import { learnerHealth } from '../functions/health.function.js'
import { getConversationHistory } from '../functions/learning/get-conversation-history.function.js'
import { getLearningGraph } from '../functions/learning/get-learning-graph.function.js'
import { getLearningTurnContext } from '../functions/learning/get-learning-turn-context.function.js'
import { hindsightAgyOpenAIChat } from '../functions/learning/hindsight-agy-openai-bridge.function.js'
import { getLearningExtractionBenchmarks, getLearningExtractionCorpus, getLearningExtractions, startLearningExtractionBenchmark } from '../functions/learning/learning-extraction-benchmark.function.js'
import { getLearningExtractorConfig, saveLearningExtractorConfigFunction } from '../functions/learning/learning-extractor-config.function.js'
import { getLearningPlaygroundFixtures, getLearningPlaygroundTurn, startLearningPlaygroundTurn } from '../functions/learning/learning-playground.function.js'
import { getOutcomeSteeringEvaluations, startLearningEpisodeAnalysis } from '../functions/learning/outcome-steering.function.js'
import { receiveReadAiWebhook } from '../functions/learning/readai-webhook.function.js'
import { receiveLearningHook } from '../functions/learning/receive-learning-hook.function.js'
import { requireApiKey } from '../middleware/require-api-key.middleware.js'

wireHTTP({ method: 'get', route: '/api/health', auth: false, func: learnerHealth })
wireHTTP({ method: 'get', route: '/api/learning/graph', func: getLearningGraph })
wireHTTP({ method: 'get', route: '/api/learning/extractor-config', func: getLearningExtractorConfig })
wireHTTP({ method: 'put', route: '/api/learning/extractor-config', func: saveLearningExtractorConfigFunction })
wireHTTP({ method: 'get', route: '/api/learning/extraction-benchmarks', func: getLearningExtractionBenchmarks })
wireHTTP({ method: 'get', route: '/api/learning/extraction-corpus', func: getLearningExtractionCorpus })
wireHTTP({ method: 'get', route: '/api/learning/extractions', func: getLearningExtractions })
wireHTTP({ method: 'post', route: '/api/learning/extraction-benchmarks', func: startLearningExtractionBenchmark })
wireHTTP({ method: 'get', route: '/api/learning/conversation-history', func: getConversationHistory })
wireHTTP({ method: 'post', route: '/api/learning/hooks/:provider', auth: false, func: receiveLearningHook })
wireHTTP({ method: 'post', route: '/api/webhooks/readai/:token', auth: false, func: receiveReadAiWebhook })
wireHTTP({ method: 'post', route: '/api/learning/turn-context', func: getLearningTurnContext })
wireHTTP({ method: 'post', route: '/api/learning/episode-analysis', func: startLearningEpisodeAnalysis })
wireHTTP({ method: 'get', route: '/api/learning/outcome-steering', func: getOutcomeSteeringEvaluations })
wireHTTP({ method: 'get', route: '/api/learning/playground/fixtures', func: getLearningPlaygroundFixtures })
wireHTTP({ method: 'post', route: '/api/learning/playground/turns', func: startLearningPlaygroundTurn })
wireHTTP({ method: 'get', route: '/api/learning/playground/turns/:runId', func: getLearningPlaygroundTurn })
wireHTTP({ method: 'post', route: '/api/internal/hindsight/v1/chat/completions', middleware: [requireApiKey], func: hindsightAgyOpenAIChat })
