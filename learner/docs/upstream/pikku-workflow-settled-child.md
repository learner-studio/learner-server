# Draft: a parent step waits forever on a child that already settled

Not filed. Patch: [`patches/@pikku%2Fkysely@0.13.48.patch`](../../../patches/@pikku%2Fkysely@0.13.48.patch)
(`findStalledRunIds`, `tellParentOfChild`, `stepAttemptStart`), on @pikku/kysely 0.13.48 with @pikku/core 0.12.166.

## What happens

A child run settles in one write, and its parent step hears of it in a second write
(`onChildWorkflowCompleted` / `onChildWorkflowFailed`). If the process dies between the two, or the second write
fails once, the parent step stays `running` (or `pending`/`scheduled`) with a `childRunId` that points at a settled
run. `KyselyWorkflowService.findStalledRunIds` counts a `running` step with a `childRunId` as in flight, so the
recovery sweep never picks the parent up. The parent run waits for good.

Reproduced: SIGKILL of `pikku serve` while the parent-step write is held by a trigger (the spike's
`child-scenario.sh`); after restart the child is `completed` and the parent stays `running`.

## The fix in the patch

Before the idle-run query, the sweep finds every unsettled step of a running run whose child settled before
`before`:

- If the child belongs to the step's current attempt (it was created after the attempt's first history row), the
  sweep writes the child's outcome to the step, fenced by the attempt (`WorkflowStepSupersededError` means a newer
  attempt owns it), and resumes the parent.
- If the child belongs to an earlier attempt (a retry keeps `childRunId`) and the step is `running` with a lapsed
  lease, the run is returned for resume, and the claim (see the fan-out draft) adopts or starts the retry's child.

## Regression tests in learner

`learner/packages/functions/test/child-claim.test.ts`, the "killed between the writes" and "one failed write of the
parent step" cases. They fail on the unpatched package and pass with the patch.
