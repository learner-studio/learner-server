#!/bin/sh
# nginx in front of studio: the only published port. Until studio signs users in itself, it also adds the
# test user's learner key to every call (a stand-in, test stack only). STUDIO_UPSTREAM is studio's host:port.
set -eu
key=$(sed -n 's/^LEARNER_API_KEY=//p' /keys/agent-key.env)
cat > /etc/nginx/conf.d/default.conf <<CONF
server {
  listen 80;
  location / {
    proxy_pass http://$STUDIO_UPSTREAM;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header x-api-key "$key";
    proxy_read_timeout 600s;
  }
}
CONF
exec nginx -g 'daemon off;'
