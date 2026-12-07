#!/bin/sh
# Starts as root only to hand a freshly mounted, root-owned /data volume (Fly.io volumes and host
# bind mounts are created root-owned) to the unprivileged node user, then drops privileges before
# the service starts. The service never runs as root.
set -eu
if [ "$(id -u)" = 0 ]; then
  chown node:node /data
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs \
    node scripts/development/index-native.mjs "$@"
fi
exec node scripts/development/index-native.mjs "$@"
