import { pikkuFunc } from '#pikku/function'
import { defineFunction } from '../../runtime/define.js'
import { ForbiddenError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { coachBaseline, learningBaseline, masteryNotifications, recordNotificationFeedback as saveNotificationFeedback } from '@learner/core/lib/learning/mastery-notifications.js'
import { BaselineStatus, GetMasteryNotificationsInput, GetMasteryProgressInput, MasteryProgress, GetMasteryNotificationsOutput, RecordNotificationFeedbackInput, RecordNotificationFeedbackOutput } from '@learner/contract'
import { masteryProgress } from '@learner/core/lib/learning/mastery-progress.js'
import { assessmentScores } from '@learner/core/lib/learning/learning-teaching-default.js'
import { sql } from 'kysely'
import { z } from 'zod'
import { Empty } from './learning-worker-runtime.function.js'
import { deviceClientId } from '../../auth.js'
import type { Services } from '../../runtime/define.js'
import { TEST_DEVICE_GAIN_RULE } from './test-devices.function.js'

/**
 * Whose mastery a caller reads (docs/specs/mastery-notifications.md S2). An admin
 * reads their own, and so does a CI test device (only its seeded readings, never the
 * learner's). A device key (scope `app`) signs in as its own device user,
 * which has no readings, so it reads the learner's: on a single-learner install
 * that is the first LEARNER_ADMIN_EMAILS account (lowercased, so matched on lower(email), as
 * auth.ts compares it). Anyone else is refused.
 */
export async function masteryLearnerFor({ config, kysely }: Pick<Services, 'config' | 'kysely'>, session: Session): Promise<string> {
  if (session.scopes.includes('admin') || session.scopes.includes('test-device')) return session.userId
  if (!session.scopes.includes('app') || !deviceClientId(session)) throw new ForbiddenError('Missing scope: admin or app')
  const email = config.adminEmails[0]
  const learner = email ? await kysely.selectFrom('user').select('id').where(sql`lower(email)`, '=', email).executeTakeFirst() : undefined
  if (!learner) throw new ForbiddenError('No learner account on this server (LEARNER_ADMIN_EMAILS)')
  return learner.id
}

/**
 * Whose live turns a Learning hook reads and writes: an admin's own, or the learner's for a
 * paired device (the Claude Code hook the desktop app installs on its Mac signs in with the
 * device key). A test device never: its confinement already refuses the call, and this says so
 * again where the learner is chosen. Anyone else is refused, as in `masteryLearnerFor`.
 */
export async function hookLearnerFor(services: Pick<Services, 'config' | 'kysely'>, session: Session): Promise<string> {
  if (session.scopes.includes('test-device')) throw new ForbiddenError('A test-device credential cannot call the Learning hook')
  return masteryLearnerFor(services, session)
}

// The three confined functions stay shared: Pikku's runtime meta does not carry `tags`, so a native one cannot admit a test device.
export const getMasteryNotifications = defineFunction({
  title: 'Mastery gains and first clear readings since a time, newest first',
  description: 'Positive only: first high-confidence readings and gains of at least +10 over the best earlier medium/high reading. Device key or admin session.',
  expose: true, readonly: true, confined: ['test-device'],
  input: GetMasteryNotificationsInput, output: GetMasteryNotificationsOutput,
  func: async (services, { since, limit }, { session }) => {
    const userId = await masteryLearnerFor(services, session)
    // A test device's synthetic history is read with its declared calibration; the rule itself is unchanged.
    const rule = session.scopes.includes('test-device') ? TEST_DEVICE_GAIN_RULE : undefined
    return { notifications: await masteryNotifications(metaDbQuery, userId, { since, limit }, rule) }
  },
})

export const getBaselineStatus = defineFunction({
  title: 'How far the learning and Speaking Coach baselines are, and the pace toward them',
  description: 'Learning: concepts tracking (one high or two medium readings) out of those the learner was exposed to. Coach: current-version speech turns per arm against the sample size the experiment needs.',
  expose: true, readonly: true, confined: ['test-device'],
  input: Empty, output: BaselineStatus,
  func: async (services, _data, { session }) => {
    const userId = await masteryLearnerFor(services, session)
    const learning = await learningBaseline(metaDbQuery, userId)
    // The coach half is the real learner's habits database: never a test device's.
    const coach = services.config.habitsDatabaseUrl && !session.scopes.includes('test-device') ? coachBaseline(await services.learnerDesktopHabits().coachArmCounts()) : null
    return {
      learning: { have: learning.have, need: learning.need, pacePerDay: learning.pacePerDay, daysLeft: learning.daysLeft },
      coach,
    }
  },
})

export const recordNotificationFeedback = defineFunction({
  title: 'What the learner did with a mastery notification (opened, nice, not right, ignored)',
  description: 'Idempotent per (run, action). recorded is false for a run that is not one of the learner\'s live readings.',
  expose: true, confined: ['test-device'],
  input: RecordNotificationFeedbackInput, output: RecordNotificationFeedbackOutput,
  func: async (services, data, { session }) => saveNotificationFeedback(metaDbQuery, await masteryLearnerFor(services, session), data),
})

export const getMasteryProgress = pikkuFunc({
  title: 'The Osmosis Map progress strip: curriculum % before and now over 24h / 7d / 30d, concepts up, reviews due',
  description: 'Positive only: no decline markers. The caller passes the curriculum\'s concept ids. Admin session or device key.',
  expose: true, readonly: true,
  input: GetMasteryProgressInput, output: MasteryProgress,
  func: async ({ config, kysely, learningVectorTurns, learningCurriculumStore }, { conceptIds }, { session }) => {
    const userId = await masteryLearnerFor({ config, kysely }, session)
    // The same scores the live turn reviews by, so "due" here is what the live turn would review.
    const { assessments } = await learningVectorTurns.lookupAssessments(userId, await learningCurriculumStore.listGraphs())
    return masteryProgress(metaDbQuery, userId, conceptIds, assessmentScores(assessments))
  },
})
