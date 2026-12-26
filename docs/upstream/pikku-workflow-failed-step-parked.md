# Draft: a failed queued step whose retry job is gone is parked for good

Not filed. Patch: the second hunk of `patches/@pikku%2Fcore@0.12.179.patch` (`PikkuWorkflowService`). Maestro carries
the same change.

## What happens

A queued step fails with attempts left, and the queue is to deliver its retry. When the run is replayed meanwhile, core
0.12.179 (since 0.12.170) throws `WorkflowAsyncException`: it parks the run and trusts that delivery. If the queue job is gone, nothing
dispatches the step again, and the run stays `running` for good. Core 0.12.166 failed the run here.

## The fix in the patch

The replay throws `failedStepError`, as in 0.12.166, so the run fails and reports why.

The cost is also that of 0.12.166: a replay caused by a sibling step can fail a run whose retry is still queued. A better
upstream fix would dispatch the retry again when its job is missing, which keeps both cases right.

## Regression test in learner

`packages/functions/test/pikku-patches.test.ts`, "PATCHED (core): a failed queued step whose retry job is gone fails its
run on replay instead of parking it for good". It fails on the stock package.
