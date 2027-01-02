#!/usr/bin/env bash
# Prepares a nightmill deployment in this directory: gets the images, creates
# the internal secrets and copies the example configuration. Safe to run again,
# for example after an update: it never overwrites configuration or secrets.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

fail() { echo "setup: $*" >&2; exit 1; }

command -v docker >/dev/null || fail "Docker is required"
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is required"
# On macOS, in a Linux VM with its own Docker and gVisor (see colima.sh).
vm=${NIGHTMILL_VM:-}
if [ "$(uname)" = Darwin ]; then vm=colima; fi
if [ "$vm" = colima ]; then
  . ./colima.sh
else
  socket=${NIGHTMILL_DOCKER_SOCKET:-/var/run/docker.sock}
  [ -S "$socket" ] || fail "no Docker socket at $socket"
  docker_gid=$(stat -c %g "$socket")
fi

# The services run as the user who owns the configuration, but never as root.
uid=$(id -u) gid=$(id -g)
if [ "$uid" = 0 ]; then uid=1000 gid=1000; fi

mkdir -p config secrets/postgres secrets/server secrets/runner secrets/egress backups
for file in config.example/*; do
  target=config/$(basename "$file")
  [ -e "$target" ] || { cp "$file" "$target"; echo "created deploy/$target"; }
done

new_secret() { # <file>...: one value in every file, unless the first one exists
  [ -s "$1" ] || od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$1"
  local first=$1; shift
  for copy in "$@"; do cp "$first" "$copy"; done
}
new_secret secrets/postgres/postgres_password secrets/server/postgres_password
new_secret secrets/runner/runner_token secrets/server/runner_token
new_secret secrets/runner/egress_token secrets/egress/egress_token
# Encrypts the secrets set in nightmill itself. Without it, they cannot be read.
new_secret secrets/server/secrets_key

if [ "$(id -u)" = 0 ]; then chown -R "$uid:$gid" config secrets backups; fi

# A release comes with release.env, which names its published images by digest.
# In a git checkout there is none, and the images are built from the source.
if [ -e release.env ]; then
  . ./release.env
  echo "fetching the images of nightmill $NIGHTMILL_VERSION"
  for pinned in "$NIGHTMILL_IMAGE" "$NIGHTMILL_HELPER_IMAGE" "$NIGHTMILL_BUILDER_IMAGE"; do
    docker pull --quiet "$pinned" >/dev/null
  done
  image=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_IMAGE")
  helper=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_HELPER_IMAGE")
  builder=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_BUILDER_IMAGE")
  # What the agent images are built on, as the release published it.
  base=$NIGHTMILL_AGENT_BASE_IMAGE
  # nightmill's checks: small, and any project may use them.
  for pinned in "$NIGHTMILL_CHECK_SECRETS_IMAGE" "$NIGHTMILL_CHECK_LICENCES_IMAGE"; do
    docker pull --quiet "$pinned" >/dev/null
  done
  check_secrets=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_CHECK_SECRETS_IMAGE")
  check_licences=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_CHECK_LICENCES_IMAGE")
else
  echo "building the images; the first time takes a few minutes"
  image=$(docker build --quiet --file ../images/nightmill/Dockerfile ..)
  helper=$(docker build --quiet ../images/git-helper)
  builder=$(docker build --quiet ../images/image-builder)
  # What every agent image is built on: the tools, and nightmill-harness.
  docker tag "$(docker build --quiet --file ../images/agent-base/Dockerfile ..)" nightmill/agent-base:local
  base=nightmill/agent-base:local
  # nightmill's checks, on their base image.
  docker tag "$(docker build --quiet ../images/check-base)" nightmill/check-base:local
  check_secrets=$(docker build --quiet --build-arg BASE_IMAGE=nightmill/check-base:local ../images/check-secrets)
  check_licences=$(docker build --quiet --build-arg BASE_IMAGE=nightmill/check-base:local ../images/check-licences)
fi
# Always built here: it contains Claude Code, which only Anthropic may distribute.
echo "building the agent's image"
agent=$(docker build --quiet --build-arg "BASE_IMAGE=$base" ../images/agent-claude-code)
# Named as well, so that `docker image prune` keeps them.
docker tag "$image" nightmill/nightmill:local
docker tag "$helper" nightmill/git-helper:local
docker tag "$builder" nightmill/image-builder:local
docker tag "$agent" nightmill/agent-claude-code:local
docker tag "$check_secrets" nightmill/check-secrets:local
docker tag "$check_licences" nightmill/check-licences:local
# OpenCode's only where an agent uses it: the image is large. The running
# server shows the agents that count. Before it runs: those of nightmill.yaml,
# or without any there, nightmill's first agent, which runs other models with
# OpenCode.
opencode=
shown_config=$(docker compose exec -T server nightmill config show 2>/dev/null) || shown_config=
# Whether an agent uses the plugin `$1`; `$2` = yes if nightmill's first agent does.
uses_plugin() {
  local pattern="^[[:space:]]*plugin:[[:space:]]*$1([[:space:]]|\$)"
  if [ -n "$shown_config" ]; then
    printf '%s\n' "$shown_config" | grep -Eq "$pattern"
    return
  fi
  grep -Eq "$pattern" config/nightmill.yaml || { [ "${2:-}" = yes ] && ! grep -q '^agents:' config/nightmill.yaml; }
}
if uses_plugin opencode yes; then
  if [ -n "${NIGHTMILL_OPENCODE_RELEASE_IMAGE:-}" ]; then
    echo "fetching OpenCode's image"
    docker pull --quiet "$NIGHTMILL_OPENCODE_RELEASE_IMAGE" >/dev/null
    opencode=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_OPENCODE_RELEASE_IMAGE")
  else
    echo "building OpenCode's image"
    opencode=$(docker build --quiet --build-arg "BASE_IMAGE=$base" ../images/agent-opencode)
  fi
  docker tag "$opencode" nightmill/agent-opencode:local
fi
# Codex's likewise: a release publishes it; a checkout builds it, from the
# binary OpenAI publishes on npm.
codex=
if uses_plugin codex; then
  if [ -n "${NIGHTMILL_CODEX_RELEASE_IMAGE:-}" ]; then
    echo "fetching Codex's image"
    docker pull --quiet "$NIGHTMILL_CODEX_RELEASE_IMAGE" >/dev/null
    codex=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_CODEX_RELEASE_IMAGE")
  else
    echo "building Codex's image"
    codex=$(docker build --quiet --build-arg "BASE_IMAGE=$base" ../images/agent-codex)
  fi
  docker tag "$codex" nightmill/agent-codex:local
fi
# Gemini CLI's likewise, from the package Google publishes on npm.
gemini_cli=
if uses_plugin gemini-cli; then
  if [ -n "${NIGHTMILL_GEMINI_CLI_RELEASE_IMAGE:-}" ]; then
    echo "fetching Gemini CLI's image"
    docker pull --quiet "$NIGHTMILL_GEMINI_CLI_RELEASE_IMAGE" >/dev/null
    gemini_cli=$(docker image inspect --format '{{.Id}}' "$NIGHTMILL_GEMINI_CLI_RELEASE_IMAGE")
  else
    echo "building Gemini CLI's image"
    gemini_cli=$(docker build --quiet --build-arg "BASE_IMAGE=$base" ../images/agent-gemini-cli)
  fi
  docker tag "$gemini_cli" nightmill/agent-gemini-cli:local
fi

# Model credentials entered in the web interface are sealed for this key, which
# only the egress proxy has: the server passes them on but cannot read them.
if [ ! -s secrets/egress/sealing_key ]; then
  docker run --rm --network none --read-only --cap-drop ALL "$image" \
    nightmill-egress --new-sealing-key > secrets/egress/sealing_key.new
  mv secrets/egress/sealing_key.new secrets/egress/sealing_key
  if [ "$(id -u)" = 0 ]; then chown "$uid:$gid" secrets/egress/sealing_key; fi
  echo "created deploy/secrets/egress/sealing_key"
fi

# Logins to private image registries, entered in the web interface, are sealed
# for this key, which only the runner has.
if [ ! -s secrets/runner/sealing_key ]; then
  docker run --rm --network none --read-only --cap-drop ALL "$image" \
    nightmill-egress --new-sealing-key > secrets/runner/sealing_key.new
  mv secrets/runner/sealing_key.new secrets/runner/sealing_key
  if [ "$(id -u)" = 0 ]; then chown "$uid:$gid" secrets/runner/sealing_key; fi
  echo "created deploy/secrets/runner/sealing_key"
fi

# Kept from the last time, unless it is set anew.
kept() { sed -n "s/^$1=//p" .env 2>/dev/null || true; }
port=${NIGHTMILL_PORT:-$(kept NIGHTMILL_PORT)}
backup_at=${NIGHTMILL_BACKUP_AT:-$(kept NIGHTMILL_BACKUP_AT)}
backup_keep=${NIGHTMILL_BACKUP_KEEP:-$(kept NIGHTMILL_BACKUP_KEEP)}
# A new backup script restarts the backup service: its container would go on with the old one.
backup_script=$(cksum < helm/nightmill/files/backup.sh | cut -d' ' -f1)

cat > .env <<ENV
# Written by setup.sh; run it again instead of editing this file.
NIGHTMILL_UID=$uid
NIGHTMILL_GID=$gid
NIGHTMILL_DOCKER_GID=$docker_gid
NIGHTMILL_DOCKER_SOCKET=$socket
NIGHTMILL_IMAGE=$image
NIGHTMILL_HELPER_IMAGE=$helper
NIGHTMILL_BUILDER_IMAGE=$builder
NIGHTMILL_CLAUDE_CODE_IMAGE=$agent
NIGHTMILL_OPENCODE_IMAGE=$opencode
NIGHTMILL_CODEX_IMAGE=$codex
NIGHTMILL_GEMINI_CLI_IMAGE=$gemini_cli
NIGHTMILL_CHECK_SECRETS_IMAGE=$check_secrets
NIGHTMILL_CHECK_LICENCES_IMAGE=$check_licences
NIGHTMILL_PORT=${port:-7080}
NIGHTMILL_BACKUP_SCRIPT=$backup_script
ENV
if [ -n "$backup_at" ]; then echo "NIGHTMILL_BACKUP_AT=$backup_at" >> .env; fi
if [ -n "$backup_keep" ]; then echo "NIGHTMILL_BACKUP_KEEP=$backup_keep" >> .env; fi

echo
runtime=$(sed -n 's/.*"gvisor": *"\([^"]*\)".*/\1/p' config/runner.json)
if [ -n "$runtime" ] && ! docker info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -x "$runtime" >/dev/null; then # not -q: it stops reading, which fails the pipe
  echo "MISSING: Docker does not know the gVisor runtime \`$runtime\`; see docs/runner.md"
fi
# Set by hand: the GitHub App named in nightmill.yaml needs its key.
if grep -q '^scm:' config/nightmill.yaml && [ ! -s secrets/server/github_private_key ]; then
  echo "MISSING: deploy/secrets/server/github_private_key, the private key of the GitHub App in config/nightmill.yaml"
fi
if [ ! -s secrets/egress/anthropic_api_key ] && [ ! -s secrets/egress/anthropic_oauth_token ]; then
  echo "MISSING: the Anthropic API key: enter it on the Setup page, or put it into deploy/secrets/egress/anthropic_api_key (or anthropic_oauth_token)"
fi
compose="docker compose"
if [ "$vm" = colima ]; then
  compose="docker --context $vm_context compose"
  echo "nightmill runs in the VM \`$vm_profile\`; for its Docker, use \`docker --context $vm_context\`."
  echo "After a restart of this computer: \`colima start --profile $vm_profile\`."
fi
echo "Next: run \`$compose up -d\` in deploy/, and set nightmill up in the browser."
