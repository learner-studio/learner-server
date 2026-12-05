Historical migrations from the previous host (see MIGRATION-SOURCE.md), kept
only as fixtures: some integration tests build an isolated schema from the
exact migration that introduced a table, function or trigger. The schema of
record is `db/postgres`. They are unedited: the workflow tables carry
Pikku's own names (`workflow_runs`, `workflow_step`) here as in learner.
