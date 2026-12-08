#!/bin/sh
set -e

# The federator runs as the unprivileged `node` user. A container started as root (the default) is
# root only for as long as it takes to hand over the directories it writes to: volumes created by
# earlier images, and files copied into them by maintenance tooling, are owned by root.
if [ "$(id -u)" = "0" ]; then
  for dir in "${STORAGE_PATH:-/app/db}" "$(dirname "${LOG_FILE:-/var/log/federator.log}")"; do
    if [ -d "$dir" ]; then
      chown -R node:node "$dir"
    fi
  done
  exec su-exec node "$@"
fi

exec "$@"
