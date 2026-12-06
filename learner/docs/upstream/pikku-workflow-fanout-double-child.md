# Draft: a fan-out of child workflows starts children twice

Not filed. Patch: [`patches/@pikku%2Fkysely@0.13.48.patch`](../../../patches/@pikku%2Fkysely@0.13.48.patch)
(`claimStepForExecution`, `adoptChildRun`; the original claim is kept as `claimStepAttempt`), on @pikku/kysely
0.13.48 with @pikku/core 0.12.166.

## What happens

Core releases a queued child step's lease once the child starts. A replay of the parent then re-arms the waiting
step (`scheduled`) and dispatches it, and `claimStepForExecution` claims it and starts a second child. A parallel
fan-out (`Promise.all` of child `workflow.do`) replays every time a sibling settles, so every child still waiting is
started again. In learner's simulated-learner experiment one wave ran its learners 2 to 4 times.

A related gap: a kill between the child's start and `setStepChildRunId` leaves the child unrecorded, and once the
lease lapses the claim starts another.

Reproduced with the spike's `fanout-scenario.sh` on `pikku serve`.

## The fix in the patch

Before the ordinary claim, `claimStepForExecution` reads the step and its current attempt's start:

- A step whose current attempt already has a child run is that child's: the claim returns `null`, and a child that
  already settled tells the step now.
- A step with no recorded child, claimed before (it has a lease), adopts the newest run started for it in this
  attempt (`wire.parentStepId`).
- Anything else (a first claim, a retry starting its child, a failed or succeeded step) goes to the original claim.

## Regression tests in learner

`learner/packages/functions/test/child-claim.test.ts`, "the step claim never starts a second child" cases and
"killed between starting the child and recording it". Each also runs the original claim on an identical row, which
starts the second child.

## Cost of the adoption lookup

The adoption reads `workflow_runs WHERE workflow = $1 AND wire::jsonb->>'parentStepId' = $2`, which no index serves:
a sequential scan of the runs of that workflow, once per claim of a step that has a lease and no recorded child
(rare: a claim after a crash between starting the child and recording it). `since` bounds it only when the step has
history. Fine at learner's size (thousands of runs). Upstream, either store the parent step id in its own indexed
column (as `parent_run_id` is) or index the expression `(workflow, (wire::jsonb->>'parentStepId'))` in the
runtime's migration; learner adds no index of its own to Pikku's table.
