# Draft: a worker killed mid-unwind leaves the run `compensating` for good

Not filed. Patch: [`patches/@pikku%2Fkysely@0.13.48.patch`](../../../patches/@pikku%2Fkysely@0.13.48.patch)
(`findIdleRunIds`, `findStalledRunIds`), on @pikku/kysely 0.13.48 with @pikku/core 0.12.166.

## What happens

A failed run with a compensate handler goes `compensating`, and `driveUnwind` works the compensate step inline under
the run's lease (`compensateFunctionStep` -> `runInline`): the step row is `running` with `lease_expires_at` NULL.
SIGKILL the worker there and nothing drives the run again. Recovery's `findStalledRunIds` -> `findIdleRunIds` only
looks at runs whose status is `running`, so the run stays `compensating`, its handler never finishes, and no
sweep, restart or later worker picks it up. A SIGTERM is fine (the graceful stop hands the step over).

## The fix in the patch

`findIdleRunIds` takes `running` and `compensating` runs. The rest of the query already treats a `running` step with
no lease and no child run as not in flight, so a dead unwind's run is idle once its rows stop moving. The sweep's
resume enqueues the orchestrator job, and `runWorkflowJobInner` sends a `compensating` run to `driveUnwind`, which
finds the step `running` with no lease, dispatches it again and finishes the unwind once.

The same gap has a second form. A run that goes `compensating` while a forward child step is in flight waits for
that child (`driveUnwind`: `plan.forwardInFlight`). If the child settles and the kill loses its tell to the parent,
idle recovery skips the run (a `running` step with a child counts as in flight), and the stalled-child pass
(`findStalledRunIds`) only reconciled parents whose status is `running`. The patch takes `compensating` parents there
too: the pass tells the step, resumes the run, and the unwind finishes.

## Regression tests in learner

`learner/packages/functions/test/pikku-patches.test.ts`:

- "a worker killed mid-unwind (a compensate step running, no lease): the compensating run is listed (#31)". Without
  the `findIdleRunIds` change the run is not listed, so nothing drives it again.
- "a compensating parent waiting on its settled child is told too": the step gets the child's outcome. Without the
  `findStalledRunIds` change it stays `running`.

(The process-kill version, a real worker killed mid-handler, was `failure-handlers.test.ts`, removed by ALL-227.)
