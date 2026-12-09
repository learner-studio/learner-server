#!/bin/sh
# One-shot: the test user (an admin, via LEARNER_ADMIN_EMAILS) and a key for it, written where the proxy reads it.
# Idempotent: a restart keeps the user and the existing key file.
set -eu
[ -f /keys/agent-key.env ] && exit 0
bun -e '
  import { SQL } from "bun"
  const db = new SQL(process.env.DATABASE_URL)
  await db`insert into "user" (id, name, email, email_verified) values (${crypto.randomUUID()}, ${"Test learner"}, ${process.env.LEARNER_ADMIN_EMAILS}, true) on conflict (email) do nothing`
  await db.close()'
bun learner/packages/functions/scripts/mint-api-key.ts "$LEARNER_ADMIN_EMAILS" --out /keys/agent-key.env
