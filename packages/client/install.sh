#!/bin/sh
# Installs nightmill's command line for the user alone, without root:
# into ~/.local/share/nightmill-cli, with ~/.local/bin/nightmill.
#   curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install-cli.sh | sh
# On Linux and macOS (x64 and arm64) it is one file that needs nothing else;
# elsewhere it runs on Node.js 18.19 or newer.
# NIGHTMILL_CLI_HOME and NIGHTMILL_CLI_BIN choose other places.
# scripts/package-client.sh fills in the four lines below for each release.
set -eu
version=@VERSION@
archive_sha256=@ARCHIVE_SHA256@
base_url=@BASE_URL@
binary_sha256s=@BINARY_SHA256S@

home=${NIGHTMILL_CLI_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/nightmill-cli}
bin=${NIGHTMILL_CLI_BIN:-$HOME/.local/bin}

fail() { echo "nightmill-cli: $*" >&2; exit 1; }
command -v curl >/dev/null || fail "curl is needed to download it"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) os=other ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) arch=other ;;
esac
# Rosetta on Apple silicon: the arm64 binary runs natively.
if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi
# The Linux binaries are built against glibc; with musl, such as on Alpine, Node.js runs it.
if [ "$os" = linux ] && { [ -e /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then os=linux-musl; fi
platform=$os-$arch
binary_sha256=
for entry in $binary_sha256s; do
  [ "${entry%%=*}" = "$platform" ] && binary_sha256=${entry#*=}
done

if [ -n "$binary_sha256" ] && [ -z "${NIGHTMILL_CLI_NODE:-}" ]; then
  name=nightmill-$version-$platform
  url=$base_url/$name.tar.gz
  sum=$binary_sha256
else
  command -v node >/dev/null ||
    fail "there is no binary for $platform: it runs on Node.js 18.19 or newer there; install that first"
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 18 || (a === 18 && b >= 19) ? 0 : 1)' ||
    fail "Node.js $(node --version) is too old: it needs 18.19 or newer"
  name=nightmill-cli
  url=$base_url/nightmill-cli-$version.tar.gz
  sum=$archive_sha256
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive="$work/download.tar.gz"
curl -fsSL "${NIGHTMILL_CLI_URL:-$url}" -o "$archive"
if command -v sha256sum >/dev/null; then got=$(sha256sum "$archive" | cut -d' ' -f1)
else got=$(shasum -a 256 "$archive" | cut -d' ' -f1)
fi
[ "$got" = "$sum" ] || fail "the download is not the release: its checksum differs"
tar -xzf "$archive" -C "$work"
rm -rf "$home.new"
mkdir -p "$(dirname "$home")" "$bin"
mv "$work/$name" "$home.new"
rm -rf "$home"
mv "$home.new" "$home"
if [ -f "$home/nightmill" ]; then ln -sf "$home/nightmill" "$bin/nightmill"
else ln -sf "$home/dist/bin.js" "$bin/nightmill"
fi
echo "nightmill $version is installed as $bin/nightmill."
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH to run it as nightmill." ;;
esac
echo "Sign in with: nightmill login <your nightmill's address>"
