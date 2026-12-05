# Draft: `rpc.startWorkflow` with a wire drops the step's run as parent

Not filed. Patch: [`patches/@pikku%2Fcore@0.12.166.patch`](../../../patches/@pikku%2Fcore@0.12.166.patch)
(`ContextAwareRPCService.startWorkflow`, `dist/wirings/rpc/rpc-runner.js`), on @pikku/core 0.12.166.

## What happens

Inside a workflow step, `rpc.startWorkflow(name, input)` records the step's run as the new run's `parentRunId`
(from `wire.workflowStep.runId`). As soon as the caller passes `options.wire`, for example to name the run's owner
(`{ wire: { type: 'http', pikkuUserId } }`), the default wire is replaced whole and `parentRunId` is gone. The same
call from the same step then starts an orphan or a child depending only on whether it named an owner.

Learner starts every run with an explicit wire (the owner is checked on read), so without the fix no run started
from a step names its parent. Learner used to work around it with a `PgKyselyWorkflowService` subclass that put the
step's run id back from its own call scope.

## The fix in the patch

When `options.wire` is passed, merge it over `{ parentRunId }` from the calling step: the step's run is still the
parent, and a wire that names its own `parentRunId` keeps it. With no `options.wire` nothing changes.

## Regression test in learner

`learner/packages/functions/test/restart-recovery.test.ts`, "a run started from inside a workflow step names that
step's run as its parent, even with an explicit wire": a step's `rpc` starts a run with `{ wire: { type, pikkuUserId } }`
and the run must carry both `parentRunId` and `pikkuUserId`. It fails on the unpatched package (the wire has no
`parentRunId`) and passes with the patch.
