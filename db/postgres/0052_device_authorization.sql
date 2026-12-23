-- Pairing through Better Auth's device authorization (RFC 8628; auth.ts, docs/specs/server-desktop-pairing.md).
-- `device_code` is the plugin's table (better-auth/plugins deviceAuthorization, schema 1.7.29), snake_case like the rest
-- of Better Auth's tables (the kysely handle camelCases them). `user_id` is the admin (or the CI minter) who claimed and
-- approved the code; the plugin deletes a row when its token is issued, denied or found expired, and sweepTestDevices
-- deletes the abandoned ones (hence the index).
CREATE TABLE device_code (
  id text PRIMARY KEY,
  device_code text NOT NULL UNIQUE,
  user_code text NOT NULL UNIQUE,
  user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  status text NOT NULL,
  last_polled_at timestamptz,
  polling_interval integer,
  client_id text,
  scope text
);
CREATE INDEX device_code_expires_at_idx ON device_code(expires_at);

-- The pairing session the token endpoint issues carries the client id it was approved for. It is confined to
-- exchangeDeviceSession for that id (auth.ts pairingSession), never the approver's own rights.
ALTER TABLE session ADD COLUMN pairing_client_id text;
