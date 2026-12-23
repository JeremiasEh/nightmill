#!/bin/sh
# Installs nightmill's command line for the user alone, without root:
# into ~/.local/share/nightmill-cli, with ~/.local/bin/nightmill.
#   curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install-cli.sh | sh
# NIGHTMILL_CLI_HOME and NIGHTMILL_CLI_BIN choose other places.
# scripts/package-client.sh fills in the three lines below for each release.
set -eu
version=@VERSION@
archive_sha256=@ARCHIVE_SHA256@
base_url=@BASE_URL@

home=${NIGHTMILL_CLI_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/nightmill-cli}
bin=${NIGHTMILL_CLI_BIN:-$HOME/.local/bin}

fail() { echo "nightmill-cli: $*" >&2; exit 1; }
command -v node >/dev/null || fail "it runs on Node.js 18.19 or newer: install that first, such as with your package manager"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 18 || (a === 18 && b >= 19) ? 0 : 1)' ||
  fail "Node.js $(node --version) is too old: it needs 18.19 or newer"
command -v curl >/dev/null || fail "curl is needed to download it"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive="$work/nightmill-cli.tar.gz"
curl -fsSL "${NIGHTMILL_CLI_URL:-$base_url/nightmill-cli-$version.tar.gz}" -o "$archive"
if command -v sha256sum >/dev/null; then sum=$(sha256sum "$archive" | cut -d' ' -f1)
else sum=$(shasum -a 256 "$archive" | cut -d' ' -f1)
fi
[ "$sum" = "$archive_sha256" ] || fail "the download is not the release: its checksum differs"
tar -xzf "$archive" -C "$work"
rm -rf "$home.new"
mkdir -p "$(dirname "$home")" "$bin"
mv "$work/nightmill-cli" "$home.new"
rm -rf "$home"
mv "$home.new" "$home"
ln -sf "$home/dist/bin.js" "$bin/nightmill"
echo "nightmill $version is installed as $bin/nightmill."
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH to run it as nightmill." ;;
esac
echo "Sign in with: nightmill login <your nightmill's address>"
