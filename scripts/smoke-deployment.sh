#!/usr/bin/env bash
# Starts the deployment with throwaway secrets, checks that every service comes
# up, and removes it again. For CI: refuses to touch an existing deployment.
set -euo pipefail
cd "$(dirname "$0")/../deploy"
for existing in .env config secrets; do
  [ ! -e "$existing" ] || { echo "deploy/$existing exists; not touching it" >&2; exit 1; }
done
cleanup() {
  docker compose down --volumes >/dev/null 2>&1 || true
  rm -rf config secrets .env
}
trap cleanup EXIT

./setup.sh
(umask 077
 openssl genrsa 2048 > secrets/server/github_private_key 2>/dev/null
 printf 'not-a-real-key' > secrets/egress/anthropic_api_key)
docker compose up -d

for _ in $(seq 60); do
  if docker compose logs --no-log-prefix server | grep -q '"nightmill is running"'; then
    docker compose exec -T server nightmill status
    docker compose exec -T server nightmill check
    echo "the deployment works"
    exit 0
  fi
  sleep 1
done
docker compose ps --all
docker compose logs
exit 1
