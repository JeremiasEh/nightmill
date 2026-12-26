#!/usr/bin/env bash
# Starts the built app against a stand-in for nightmill, with a token in the
# Keychain, and checks that it asks with it and keeps running. For CI on macOS:
# it writes the app's settings and a Keychain item of the user running it.
set -uo pipefail
app=$1
out=${2:-$RUNNER_TEMP}
here=$(cd "$(dirname "$0")" && pwd)
url=http://localhost:7080

# A failure, also as an annotation of the check, with what the app and the stand-in said.
fail() {
  screencapture -x "$out/screen.png" || true
  echo "::error title=smoke::$1"
  tail -n 5 "$out/app.log" | while IFS= read -r line; do echo "::error title=app::$line"; done
  tail -n 3 "$out/requests.log" | while IFS= read -r line; do echo "::error title=requests::$line"; done
  cat "$out/app.log" "$out/requests.log"
  exit 1
}

python3 "$here/fake-nightmill.py" 7080 > "$out/requests.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true; pkill -x nightmill-desktop || true' EXIT

config="$HOME/Library/Application Support/io.nightmill.app"
mkdir -p "$config"
printf '{"current":"%s","instances":[{"url":"%s","email":"jo@example.com"}]}\n' "$url" "$url" > "$config/app.json"
security add-generic-password -U -A -s io.nightmill.app -a "$url" -w nmt_smoke-test-token ||
  fail "cannot put the token into the Keychain"

"$app/Contents/MacOS/nightmill-desktop" > "$out/app.log" 2>&1 &
sleep 15
pgrep -x nightmill-desktop > /dev/null || fail "the app did not keep running"
grep -q "^token GET /api/v1/tickets?status=waiting" "$out/requests.log" ||
  fail "the app did not ask nightmill with its token"
grep -q "^NO-TOKEN" "$out/requests.log" && fail "the app asked without its token"
# Opening it again shows the panel.
open "$app"
sleep 5
screencapture -x "$out/screen.png" || true
pgrep -x nightmill-desktop > /dev/null || fail "the app stopped when it was opened again"
cat "$out/app.log" "$out/requests.log"
security delete-generic-password -s io.nightmill.app -a "$url" > /dev/null
