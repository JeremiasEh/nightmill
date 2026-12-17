#!/usr/bin/env bash
# Starts the deployment with throwaway secrets, checks that every service comes
# up, and removes it again. For CI: refuses to touch an existing deployment.
# Takes the directory of the deployment; default: the one of this checkout.
set -euo pipefail
cd "${1:-$(dirname "$0")/../deploy}"
for existing in .env config secrets backups; do
  [ ! -e "$existing" ] || { echo "deploy/$existing exists; not touching it" >&2; exit 1; }
done
cookies=$(mktemp)
cleanup() {
  rm -f "$cookies"
  docker compose down --volumes >/dev/null 2>&1 || true
  rm -rf config secrets backups .env
}
trap cleanup EXIT

./setup.sh
# In a VM (as on macOS), compose talks to the VM's Docker.
if [ "${NIGHTMILL_VM:-}" = colima ]; then export DOCKER_CONTEXT=colima-${NIGHTMILL_VM_PROFILE:-nightmill}; fi
(umask 077
 openssl genrsa 2048 > secrets/server/github_private_key 2>/dev/null
 printf 'not-a-real-key' > secrets/egress/anthropic_api_key)
docker compose up -d

for _ in $(seq 60); do
  if docker compose logs --no-log-prefix server | grep -q '"nightmill is running"'; then
    docker compose exec -T server nightmill status
    docker compose exec -T server nightmill check
    password=$(docker compose exec -T server nightmill user add smoke@example.com | sed -n 's/.*only now: //p')
    api=http://localhost:7080/api/v1
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$api/projects")" = 401 ]
    curl -fsS -c "$cookies" -H 'content-type: application/json' \
      -d "{\"email\":\"smoke@example.com\",\"password\":\"$password\"}" "$api/session"
    curl -fsS -b "$cookies" "$api/projects"
    echo
    script=$(curl -fsS http://localhost:7080/ | sed -n 's/.*src="\(\/assets\/[^"]*\)".*/\1/p')
    [ -n "$script" ] # the web interface is in the image
    curl -fsS -o /dev/null "http://localhost:7080$script"
    docker compose up -d --wait --wait-timeout 90 server # healthy

    # A backup, checked, and restored: the account is back.
    docker compose run --rm backup now
    backup=$(cd backups && ls -1 nightmill-*.dump | tail -n 1)
    docker compose exec -T server nightmill user remove smoke@example.com
    docker compose stop server backup
    docker compose run --rm backup restore "$backup"
    docker compose start server backup
    docker compose up -d --wait --wait-timeout 90 server
    docker compose exec -T server nightmill user list | grep -q smoke@example.com
    echo "the deployment works"
    exit 0
  fi
  sleep 1
done
docker compose ps --all
docker compose logs
exit 1
