// Queue workers (names, handlers and worker settings kept from the previous host). The worker process drains
// these; the API only enqueues.
import { wireQueueWorker } from '#pikku/queue'
import { rollingQueueConfig } from '@learner/core/lib/workflow/rolling-queue.js'
import { exportLearningConceptTagStep, learningConceptTagQueue } from '../functions/learning/learning-concept-tag-rpc.function.js'
import { exportLearningPromptAbStep, learningPromptAbQueue } from '../functions/learning/learning-prompt-ab.function.js'
import { learningVectorConceptQueue } from '../functions/learning/learning-vector-rolling.function.js'
import { learningExposureDrainQueue } from '../functions/queues/learning/learning-exposure-drain.queue.js'
import { learningHookIngestQueue } from '../functions/queues/learning/learning-hook-ingest.queue.js'
import { learningIncGradingLunaQueue, learningIncGradingOpusQueue } from '../functions/learning/learning-incremental-grading-experiment.function.js'
import { learningMaintenanceQueue } from '../functions/queues/learning/learning-maintenance.queue.js'
import { learningMasteryAbFlashQueue, learningMasteryAbJevQueue, learningMasteryAbReferenceQueue } from '../functions/learning/learning-mastery-model-comparison.function.js'
import { telemetryOutboxQueue } from '../functions/queues/telemetry-outbox.queue.js'

wireQueueWorker({ name: 'learning.concept-tag-audit', func: exportLearningConceptTagStep, config: { batchSize: 4, pollInterval: 1000 } })
wireQueueWorker({ name: 'learning.concept-tag', func: learningConceptTagQueue, config: rollingQueueConfig(5) })
wireQueueWorker({ name: 'learning.incremental-grading-luna', func: learningIncGradingLunaQueue, config: rollingQueueConfig(6) })
wireQueueWorker({ name: 'learning.incremental-grading-opus', func: learningIncGradingOpusQueue, config: rollingQueueConfig(3) })
wireQueueWorker({ name: 'learning.maintenance', func: learningMaintenanceQueue, config: { batchSize: 1 } })
wireQueueWorker({ name: 'learning.mastery-ab-reference', func: learningMasteryAbReferenceQueue, config: rollingQueueConfig(3) })
wireQueueWorker({ name: 'learning.mastery-ab-flash', func: learningMasteryAbFlashQueue, config: rollingQueueConfig(3) })
wireQueueWorker({ name: 'learning.mastery-ab-jev', func: learningMasteryAbJevQueue, config: rollingQueueConfig(10) })
wireQueueWorker({ name: 'learning.prompt-ab-audit', func: exportLearningPromptAbStep, config: { batchSize: 4, pollInterval: 1000 } })
wireQueueWorker({ name: 'learning.prompt-ab', func: learningPromptAbQueue, config: rollingQueueConfig(9) })
wireQueueWorker({ name: 'learning.vector-concepts', func: learningVectorConceptQueue, config: rollingQueueConfig(9) })
wireQueueWorker({ name: 'learning.exposure-drain', func: learningExposureDrainQueue, config: { batchSize: 2, prefetch: 2 } })
wireQueueWorker({ name: 'learning.hook-ingest', func: learningHookIngestQueue, config: { batchSize: 1, prefetch: 1 } })
wireQueueWorker({ name: 'telemetry.outbox', func: telemetryOutboxQueue, config: { batchSize: 2 } })
