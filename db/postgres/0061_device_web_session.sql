-- The web UI inside the app (ALL-450): a web session a paired device opened for its owner (createWebSession, auth.ts
-- deviceWebSession) names the key that opened it, and goes with it: revoking or replacing the key deletes the session.
ALTER TABLE session ADD COLUMN device_key_id text REFERENCES apikey(id) ON DELETE CASCADE;
CREATE INDEX session_device_key_id_idx ON session(device_key_id) WHERE device_key_id IS NOT NULL;
