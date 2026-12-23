import { defineSecret } from '@pikku/core/secret'
import { z } from 'zod'

// Learner's own credentials, read through Pikku's `secrets` (over the process environment: the units load each file
// in /etc/learner as an EnvironmentFile). Better Auth's are declared by the auth scaffold.

export const ApiKeySchema = z.string()

defineSecret({
  name: 'typesafeApiKey', displayName: 'TypeSafe API key', secretId: 'TYPESAFE_API_KEY', schema: ApiKeySchema, optional: true,
  description: 'Typed decisions (TypeSafeDecisionService); absent, they are off. /etc/learner/typesafe.env',
})

defineSecret({
  name: 'growthbookReadKey', displayName: 'GrowthBook read-only key', secretId: 'LEARNER_GROWTHBOOK_READ_KEY', schema: ApiKeySchema, optional: true,
  description: 'A GrowthBook `readonly` API key for getSpeakingCoachDesign; absent, it answers 503. /etc/learner/growthbook-read.env',
})
