#!/usr/bin/env sh
set -eu
# Install qmd in the NAS Pi container for memory_search support.
# Usage: scripts/install-qmd.sh
CONTAINER=${PI_WECHAT_CONTAINER:-pi-agent}
echo "Installing qmd in container: $CONTAINER"
docker exec "$CONTAINER" npm install -g @tobilu/qmd
docker exec "$CONTAINER" qmd --version || true
echo "qmd install finished. Remember to run: qmd collection add /root/.pi/agent/memory --name pi-memory && qmd embed"
