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

`learner/packages/functions/test/failure-handlers.test.ts`: a real worker (`pikku serve`) holds each of the two
failure handlers mid-write on a lock, is killed (SIGKILL and SIGTERM), and a new worker finishes the run to one
effect. Without the patch both SIGKILL cases time out with the run `compensating` and the compensate step `running`.

`learner/packages/functions/test/child-claim.test.ts`, "killed between the writes while the parent was compensating":
a parent set `compensating` with its child step `running` and the child `completed`; startup recovery tells the step
(`succeeded`) and the run leaves `compensating`, with one child. Without the `findStalledRunIds` change the run is
still `compensating` after 60 s.
