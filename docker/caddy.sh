#!/bin/sh
# Loads the test user's key from the seed's key file into the environment the Caddyfile reads, then runs Caddy.
set -eu
LEARNER_API_KEY=$(sed -n 's/^LEARNER_API_KEY=//p' /keys/agent-key.env)
export LEARNER_API_KEY
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
