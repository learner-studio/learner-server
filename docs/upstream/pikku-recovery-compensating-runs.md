# Draft: a worker killed mid-unwind leaves the run `compensating` for good

Not filed. Patches: `patches/@pikku%2Fkysely@0.13.54.patch` (`findStalledRunIds`) and
the first hunk of `patches/@pikku%2Fcore@0.12.175.patch` (`runWorkflowJobInner`).

## What happens

A failed run with a compensate handler goes `compensating`, and `driveUnwind` works the compensate step inline under
the run's lease (`compensateFunctionStep` -> `runInline`): the step row is `running` with a 60 s step lease (since core
0.12.175; NULL before).
SIGKILL the worker there and nothing drives the run again. Recovery's `findStalledRunIds` only
looks at runs whose status is `running`, so the run stays `compensating`, its handler never finishes, and no
sweep, restart or later worker picks it up. A SIGTERM is fine (the graceful stop hands the step over).

## The fix in the patches

`findStalledRunIds` takes `running` and `compensating` runs. The rest of the query already treats a `running` step with
a lapsed (or no) lease and no child run as not in flight, so a dead unwind's run is idle once its lease lapses. The sweep's
resume enqueues the orchestrator job, and `runWorkflowJobInner` sends a `compensating` run to `driveUnwind`, which
finds the step's lease lapsed, dispatches it again and finishes the unwind once.

The same gap has a second form. A run that goes `compensating` while a forward child step is in flight waits for
that child (`driveUnwind`: `plan.forwardInFlight`). If the child settles and the kill loses its tell to the parent,
the step stays `running`. For a `running` parent the replay settles such a step (`settleStepFromChild` in `rpcStep`),
but an unwind does not replay the body. The core patch calls `settleStepFromChild` on the run's steps before
`driveUnwind`, under the same run lease.

## Regression tests in learner

`packages/functions/test/pikku-patches.test.ts`; both fail on the stock packages:

- "PATCHED (kysely): a worker killed mid-unwind (a compensate step running, its lease lapsed): the compensating run is listed
  (#31)".
- "PATCHED (core, kysely): a compensating parent waiting on it is listed, and its unwind goes on".
