#!/usr/bin/env bash
# Builds the developer command line (packages/client) as one executable that
# needs no Node.js, and packs it: the client bundled into a single script, put
# into a copy of the Node.js that runs this (a Node.js single executable
# application). Run it on the system the binary is for: Linux, macOS, or
# Windows in Git Bash. Writes <output directory>/nightmill-<version>-<platform>
# .tar.gz (.zip on Windows), with nightmill (nightmill.exe) and the licence.
#   build-cli-binary.sh <version> <output directory>
set -euo pipefail
[ $# = 2 ] || { sed -n '8p' "$0" >&2; exit 2; }
version=$1 out=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-z.]+)?$ ]] || { echo "not a version: $version" >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
client=$root/packages/client
bin=$client/node_modules/.bin
[ -e "$bin/esbuild" ] && [ -e "$bin/postject" ] || { echo "install first: pnpm install" >&2; exit 1; }

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) os=windows ;;
  *) echo "no binary for $(uname -s)" >&2; exit 1 ;;
esac
case "$(node -p process.arch)" in
  x64) arch=x64 ;;
  arm64) arch=arm64 ;;
  *) echo "no binary for $(node -p process.arch)" >&2; exit 1 ;;
esac
platform=$os-$arch
name=nightmill-$version-$platform
exe=nightmill
[ "$os" = windows ] && exe=nightmill.exe

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# What Node.js reads on Windows has to be a Windows path.
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

# One CommonJS script, as a single executable application runs it.
"$bin/esbuild" "$client/src/bin.ts" --bundle --platform=node --format=cjs \
  --target=node24 --legal-comments=none --log-level=warning \
  "--define:NIGHTMILL_CLI_VERSION=\"$version\"" --outfile="$work/nightmill.cjs"

cat > "$work/sea.json" <<JSON
{
  "main": "$(native "$work/nightmill.cjs")",
  "output": "$(native "$work/nightmill.blob")",
  "disableExperimentalSEAWarning": true,
  "useSnapshot": false,
  "useCodeCache": false
}
JSON
node --experimental-sea-config "$(native "$work/sea.json")" >"$work/sea.log" 2>&1 || { cat "$work/sea.log" >&2; exit 1; }

mkdir -p "$work/$name"
target=$work/$name/$exe
cp "$(node -p process.execPath)" "$target"
chmod u+w,+x "$target"
fuse=NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
# postject warns about ELF notes it does not need; only its failure counts.
if [ "$os" = darwin ]; then
  codesign --remove-signature "$target"
  "$bin/postject" "$target" NODE_SEA_BLOB "$work/nightmill.blob" \
    --sentinel-fuse "$fuse" --macho-segment-name NODE_SEA >/dev/null
  # Signed ad hoc, as the Mac app is: macOS runs nothing unsigned on Apple silicon.
  codesign --sign - "$target"
else
  "$bin/postject" "$(native "$target")" NODE_SEA_BLOB "$(native "$work/nightmill.blob")" \
    --sentinel-fuse "$fuse" >/dev/null 2>"$work/postject.log" || { cat "$work/postject.log" >&2; exit 1; }
fi
# It has to run, as the version it was built as.
answer=$("$target" --version 2>&1 | tr -d '\r') || true
[ "$answer" = "$version" ] || { echo "the binary does not run: it answered: $answer" >&2; exit 1; }
cp "$root/LICENSE" "$work/$name/LICENSE"

mkdir -p "$out"
out=$(cd "$out" && pwd)
if [ "$os" = windows ]; then
  (cd "$work" && 7z a -tzip -bso0 -bsp0 "$(native "$out/$name.zip")" "$name" >/dev/null)
  echo "$out/$name.zip"
else
  tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name" 2>/dev/null ||
    tar -C "$work" -czf "$out/$name.tar.gz" "$name" # macOS's tar has no --owner
  echo "$out/$name.tar.gz"
fi
