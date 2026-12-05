# Draft: concurrent orchestration passes of one run renumber its looped steps

Not filed. **Found by code reading only; not reproduced against a running server.**
Patch: [`patches/@pikku%2Fcore@0.12.166.patch`](../../../patches/@pikku%2Fcore@0.12.166.patch)
(`PikkuWorkflowService.runWorkflowJob`), on @pikku/core 0.12.166.

## What happens

Every pass of a run in one process shares one replay context. `runWorkflowJob` calls `beginReplay`, which resets
the context's step ordinals, before the pass takes the run lease. A second pass that arrives while the first is
running resets the ordinals under it, so the first pass's looped steps (`name#n`) are renumbered, even though the
lease then turns the second pass away.

## The fix in the patch

`runWorkflowJob` runs one pass of a run at a time per process, in arrival order (a per-run promise chain). A failed
pass releases the run for the next one. Other processes have their own contexts and stay fenced by the run lease.

## Regression test in learner

`learner/packages/functions/test/workflow-orchestration-serial.test.ts`, on the stock `PgKyselyWorkflowService`:
three passes of one run never overlap and run in order; passes of different runs still overlap.
