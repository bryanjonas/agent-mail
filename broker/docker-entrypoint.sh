#!/bin/sh
set -eu

# Named Docker volumes are initially owned by root. Fix only the application
# data directory, then drop privileges before Node opens the database.
mkdir -p /data
chown agentmail:agentmail /data
exec su-exec agentmail "$@"
