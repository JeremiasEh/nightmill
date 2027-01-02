#!/usr/bin/env bash
# Packs what it takes to run a release, without the source: the deployment, and
# what the agent's image is built from. The images are named by digest.
#   package-release.sh <version> <output.tar.gz> <nightmill> <git-helper> <image-builder> <agent-opencode> <agent-codex> <agent-gemini-cli> <agent-base> <check-secrets> <check-licences> <check-base>
set -euo pipefail
[ $# = 12 ] || { sed -n '4p' "$0" >&2; exit 2; }
version=$1 output=$(realpath -m "$2")
shift 2
for image in "$@"; do
  [[ $image =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || { echo "not named by digest: $image" >&2; exit 1; }
done
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# From git, so that no configuration or secret of this checkout gets in.
git archive --prefix=nightmill/ HEAD deploy images/agent-claude-code LICENSE | tar -x -C "$work"
cat > "$work/nightmill/deploy/release.env" <<ENV
# Written for this release; setup.sh reads it.
NIGHTMILL_VERSION=$version
NIGHTMILL_IMAGE=$1
NIGHTMILL_HELPER_IMAGE=$2
NIGHTMILL_BUILDER_IMAGE=$3
NIGHTMILL_OPENCODE_RELEASE_IMAGE=$4
NIGHTMILL_CODEX_RELEASE_IMAGE=$5
NIGHTMILL_GEMINI_CLI_RELEASE_IMAGE=$6
NIGHTMILL_AGENT_BASE_IMAGE=$7
NIGHTMILL_CHECK_SECRETS_IMAGE=$8
NIGHTMILL_CHECK_LICENCES_IMAGE=$9
NIGHTMILL_CHECK_BASE_IMAGE=${10}
ENV
tar -C "$work" --sort=name --owner=0 --group=0 --numeric-owner -czf "$output" nightmill
