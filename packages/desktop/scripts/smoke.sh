#!/usr/bin/env bash
# Starts the built app against a stand-in for nightmill, with a token in the
# Keychain, and checks that it asks with it and keeps running. For CI on macOS:
# it writes the app's settings and a Keychain item of the user running it.
set -euo pipefail
app=$1
out=${2:-$RUNNER_TEMP}
here=$(cd "$(dirname "$0")" && pwd)
url=http://localhost:7080

python3 "$here/fake-nightmill.py" 7080 > "$out/requests.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT

config="$HOME/Library/Application Support/io.nightmill.app"
mkdir -p "$config"
printf '{"current":"%s","instances":[{"url":"%s","email":"jo@example.com"}]}\n' "$url" "$url" > "$config/app.json"
security add-generic-password -U -A -s io.nightmill.app -a "$url" -w nmt_smoke-test-token

open "$app"
sleep 15
pgrep -x nightmill-desktop
grep -q "^token GET /api/v1/tickets?status=waiting" "$out/requests.log" || { cat "$out/requests.log"; exit 1; }
! grep -q "^NO-TOKEN" "$out/requests.log" || { cat "$out/requests.log"; exit 1; }
# Opening it again shows the panel.
open "$app"
sleep 5
screencapture -x "$out/screen.png" || true
pgrep -x nightmill-desktop
cat "$out/requests.log"
osascript -e 'quit app "nightmill"' || pkill -x nightmill-desktop
security delete-generic-password -s io.nightmill.app -a "$url" >/dev/null
