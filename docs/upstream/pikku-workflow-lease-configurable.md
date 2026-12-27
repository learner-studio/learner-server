# Draft: the step and run leases are constants

Not filed. Patch: the `workflow-constants.js` and `workflow-run-lease.js` hunks of
`patches/@pikku%2Fcore@0.12.180.patch`. Not a bug: an option Pikku lacks.

## What happens

A step worked inline holds a 60 s lease (`DEFAULT_STEP_LEASE_MS`, `runInlineRetryLoop`) and its pass a 30 s run lease
(`holdLease`'s default), each renewed three times per lease. Neither can be set: a queued step reads its queue's
`lockDuration` or `visibilityTimeout`, but the generated `wf-step-*` queues are wired with no config, and an inline
step reads the constant. Recovery's timing can be set (`workflow.recovery`), the leases it waits for cannot.

So a test that kills a worker mid-step waits out a full minute per case before another worker may take the step.
Learner's crash proof has 25 such cases (`scripts/scenarios.ts`): about 25 minutes of waiting.

## The change in the patch

`DEFAULT_STEP_LEASE_MS` is `PIKKU_WORKFLOW_STEP_LEASE_MS` when the process sets it, else 60 s as before. A run's lease
(`holdWorkflowLease`) is half of it, which is the stock 30 s when unset. The renewal rule is untouched: three renewals
per lease, so a live step's lease is renewed at a third of its length whatever the length.

Only `scripts/scenarios.ts` sets the variable (15 s: renewed every 5 s; a run's lease 7.5 s, renewed every 2.5 s), on
the servers it starts. No unit, release or environment file names it.

**Upstream suggestion.** A `workflow.stepLeaseMs` / `workflow.runLeaseMs` config beside `workflow.recovery`, read by
`runInlineRetryLoop`, `stepLeaseMsForQueue` and `holdRunLease`.

## Regression test in learner

`packages/functions/test/pikku-patches.test.ts`, "PATCHED (core): a step's lease is 60 s unless the process names
another in PIKKU_WORKFLOW_STEP_LEASE_MS". It fails on the stock package.
