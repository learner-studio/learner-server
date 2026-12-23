-- Better Auth's `virtualUser` user field (@pikku/better-auth pikkuVirtualUser, auth.ts): marks the synthetic accounts
-- Pikku scenarios sign in as. Only a virtual-user sign-in creates or reads one, and that sign-in is registered only
-- under `pikku dev` or the explicit PIKKU_ALLOW_VIRTUAL_USER_SIGN_IN opt-in, never in production.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS virtual_user boolean NOT NULL DEFAULT false;
