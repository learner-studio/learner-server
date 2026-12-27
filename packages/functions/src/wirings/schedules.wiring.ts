// Schedules: they run in the worker, and only when LEARNER_SCHEDULES_ENABLED=true (services.ts).
import { wireScheduler } from '#pikku/scheduler'
import { scheduledLearningArchiveAdmission } from '../functions/learning/learning-archive-coordinator.function.js'
import { scheduledLearningDriftPanel } from '../functions/learning/learning-drift-panel.function.js'
import { recoverLearningReactiveConsolidation } from '../functions/learning/learning-reactive-consolidation.function.js'
import { scheduledLearningReactiveStallCheck } from '../functions/learning/learning-reactive-health.function.js'
import { scheduledLearningUncataloguedTopics } from '../functions/learning/learning-uncatalogued-topics.function.js'
import { sweepTestDevices } from '../functions/learning/test-devices.function.js'
import { scheduledLearningExposureDrain } from '../functions/scheduled/learning-exposure.scheduled.js'
import { scheduledLearningFeedbackTraces } from '../functions/scheduled/learning-feedback-traces.scheduled.js'
import { scheduledLearningLosslessArchiveSweep } from '../functions/scheduled/learning-lossless-archive.scheduled.js'
import { scheduledLearningSemanticIndex } from '../functions/scheduled/learning-semantic-index.scheduled.js'
import { scheduledTelemetryOutboxRecovery } from '../functions/scheduled/telemetry-outbox.scheduled.js'

wireScheduler({ name: 'learning-archive-coalescing-recovery', schedule: '* * * * *', func: scheduledLearningArchiveAdmission })
wireScheduler({ name: 'learning-feedback-langfuse-export', schedule: '* * * * *', func: scheduledLearningFeedbackTraces })
wireScheduler({ name: 'learning-exposure-drain-reconcile', schedule: '* * * * *', func: scheduledLearningExposureDrain })
wireScheduler({ name: 'learning-lossless-archive-sweep', schedule: '* * * * *', func: scheduledLearningLosslessArchiveSweep })
wireScheduler({ name: 'learningReactiveConsolidation', schedule: '*/1 * * * *', func: recoverLearningReactiveConsolidation })
wireScheduler({ name: 'learning-reactive-stall-check', schedule: '*/15 * * * *', func: scheduledLearningReactiveStallCheck })
wireScheduler({ name: 'learning-canonical-semantic-index', schedule: '*/2 * * * *', func: scheduledLearningSemanticIndex })
wireScheduler({ name: 'telemetry-outbox-recovery', schedule: '* * * * *', func: scheduledTelemetryOutboxRecovery })
wireScheduler({ name: 'learner-test-device-sweep', schedule: '*/5 * * * *', func: sweepTestDevices })
wireScheduler({ name: 'learning-drift-panel', schedule: '0 4 * * *', func: scheduledLearningDriftPanel })
wireScheduler({ name: 'learning-uncatalogued-topics', schedule: '0 5 * * *', func: scheduledLearningUncataloguedTopics })
