#!/usr/bin/env bash
# Packs a release of this checkout, with its images in a local registry, and
# installs it with its installer as a user would; then updates it. Checks that
# nightmill comes up with a setup link, and that an update keeps the
# configuration and the secrets. For CI: needs Docker with gVisor, and no
# nightmill running on this host.
set -euo pipefail
cd "$(dirname "$0")/.."

version=0.0.0-smoke
registry=localhost:5099
registry_image=registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
work=$(mktemp -d)
home=$work/home
cleanup() {
  if [ -e "$home/deploy/.env" ]; then (cd "$home/deploy" && docker compose down --volumes >/dev/null 2>&1) || true; fi
  docker rm -f nightmill-smoke-registry >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "smoke-installer: $*" >&2; exit 1; }

echo "packing a release"
docker run -d --name nightmill-smoke-registry -p "127.0.0.1:${registry#*:}:5000" "$registry_image" >/dev/null
push() { # <name> <docker build arguments...>: prints the image by digest
  local name=$1; shift
  docker build --quiet -t "$registry/$name:$version" "$@" >/dev/null
  docker push --quiet "$registry/$name:$version" >/dev/null
  docker image inspect --format '{{index .RepoDigests 0}}' "$registry/$name:$version"
}
nightmill=$(push nightmill --file images/nightmill/Dockerfile .)
helper=$(push nightmill-git-helper images/git-helper)
builder=$(push nightmill-image-builder images/image-builder)
base=$(push nightmill-agent-base --file images/agent-base/Dockerfile .)
opencode=$(push nightmill-agent-opencode --build-arg "BASE_IMAGE=$base" images/agent-opencode)
# Codex's and Gemini CLI's images are pulled only where an agent uses them, which none does here: stand-ins.
codex=$helper gemini=$helper
check_base=$(push nightmill-check-base images/check-base)
check_secrets=$(push nightmill-check-secrets --build-arg "BASE_IMAGE=$check_base" images/check-secrets)
check_licences=$(push nightmill-check-licences --build-arg "BASE_IMAGE=$check_base" images/check-licences)
scripts/package-release.sh "$version" "$work/nightmill.tar.gz" "$nightmill" "$helper" "$builder" "$opencode" "$codex" "$gemini" "$base" \
  "$check_secrets" "$check_licences" "$check_base"
scripts/package-installer.sh "$version" "$work/nightmill.tar.gz" "$work/install.sh"
# Only what the release names may be used: not the images built above.
docker rmi "$registry/nightmill:$version" "$registry/nightmill-git-helper:$version" \
  "$registry/nightmill-image-builder:$version" "$registry/nightmill-agent-opencode:$version" \
  "$registry/nightmill-agent-base:$version" "$registry/nightmill-check-base:$version" \
  "$registry/nightmill-check-secrets:$version" "$registry/nightmill-check-licences:$version" >/dev/null

install() {
  NIGHTMILL_HOME=$home NIGHTMILL_RELEASE_URL=file://$work/nightmill.tar.gz sh "$work/install.sh" "$@" </dev/null
}

echo "installing it, with answers from the website"
output=$(install --url http://localhost:7080 --plan size:team,models:anthropic) || fail "the installer failed"
echo "$output"
grep -q "nightmill $version is running" <<<"$output" || fail "not running"
link=$(sed -n 's/^ *\(http:\/\/localhost:7080\/#setup=[A-Z0-9-]*&plan=size:team,models:anthropic\)$/\1/p' <<<"$output")
[ -n "$link" ] || fail "no setup link with the plan"
grep -q "^  publicUrl: http://localhost:7080$" "$home/deploy/config/nightmill.yaml" || fail "no address in nightmill.yaml"
if install --url 'https://x/y' >/dev/null 2>&1; then fail "the installer took an address with a path"; fi
curl -fsS -o /dev/null http://localhost:7080/api/v1/health || fail "the server does not answer"
key=$(cat "$home/deploy/secrets/server/secrets_key")

echo "updating it"
echo "# kept" >> "$home/deploy/config/nightmill.yaml"
output=$(install) || fail "the update failed"
grep -q "Updating nightmill in $home" <<<"$output" || fail "not an update"
grep -q "^# kept$" "$home/deploy/config/nightmill.yaml" || fail "the update changed the configuration"
[ "$(cat "$home/deploy/secrets/server/secrets_key")" = "$key" ] || fail "the update changed the secrets"
curl -fsS -o /dev/null http://localhost:7080/api/v1/health || fail "the server does not answer after the update"

echo "updating it with update.sh"
printf '{"tag_name": "v0.0.0"}' > "$work/same.json" # the numbers of $version
printf '{"tag_name": "v0.0.1"}' > "$work/newer.json"
update() { # <latest.json>
  NIGHTMILL_LATEST_URL=file://$work/$1 NIGHTMILL_INSTALLER_URL=file://$work/install.sh \
    NIGHTMILL_RELEASE_URL=file://$work/nightmill.tar.gz "$home/deploy/update.sh" </dev/null
}
output=$(update same.json) || fail "update.sh failed without an update"
grep -q "is the latest release" <<<"$output" || fail "update.sh updated to the same version"
output=$(update newer.json) || fail "update.sh failed"
echo "$output" | tail -3
grep -q "nightmill 0.0.1 is running" <<<"$output" || fail "update.sh did not update"
ls "$home/deploy/backups/" | grep -q '^nightmill-.*\.dump$' || fail "update.sh did not back up first"
grep -q "^# kept$" "$home/deploy/config/nightmill.yaml" || fail "update.sh changed the configuration"
curl -fsS -o /dev/null http://localhost:7080/api/v1/health || fail "the server does not answer after update.sh"

echo "checking the checksum"
printf 'tampered' >> "$work/nightmill.tar.gz"
if install >/dev/null 2>&1; then fail "the installer took an archive that does not match"; fi
echo "smoke-installer: ok"
