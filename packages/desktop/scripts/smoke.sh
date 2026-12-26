#!/usr/bin/env bash
# Starts the built app against a stand-in for nightmill, with a token in the
# Keychain, and checks that it asks with it and keeps running. For CI on macOS:
# it writes the app's settings and a Keychain item of the user running it.
set -uo pipefail
app=$1
out=${2:-$RUNNER_TEMP}
# A folder with an update to offer: latest.json and the signed app.
updates=${3:-}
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

python3 "$here/fake-nightmill.py" 7080 ${updates:+"$updates"} > "$out/requests.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true; pkill -x nightmill-desktop || true' EXIT

config="$HOME/Library/Application Support/io.nightmill.app"
mkdir -p "$config"
printf '{"current":"%s","instances":[{"url":"%s","email":"jo@example.com"}]}\n' "$url" "$url" > "$config/app.json"
# A keychain of its own, with the token trusted for this build of the app, as
# if the app had kept it there itself: otherwise macOS asks first.
keychain="$out/smoke.keychain-db"
security create-keychain -p smoke "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p smoke "$keychain"
before=$(security default-keychain -d user | tr -d ' "')
security list-keychains -d user -s "$keychain"
security default-keychain -d user -s "$keychain"
trap 'kill $server 2>/dev/null || true; pkill -x nightmill-desktop || true; security default-keychain -d user -s "$before"; security delete-keychain "$keychain"' EXIT
cdhash=$(codesign -dvvv --arch "$(uname -m)" "$app" 2>&1 | sed -n 's/^CDHash=//p')
security add-generic-password -U -s io.nightmill.app -a "$url" -w nmt_smoke-test-token -T "$app" "$keychain" ||
  fail "cannot put the token into the Keychain"
security set-generic-password-partition-list -S "apple-tool:,apple:,cdhash:$cdhash" \
  -s io.nightmill.app -a "$url" -k smoke "$keychain" > /dev/null ||
  fail "cannot let the app read the token"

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

if [ -n "$updates" ]; then
  grep -q "^update GET /latest.json" "$out/requests.log" || fail "the app did not look for an update"
  # Clicking the panel's button needs assistive access for this shell; where
  # the runner has none, the rest is not tried.
  before=$(pgrep -x nightmill-desktop)
  # Opening it again shows the panel, in case it hid when it lost the focus.
  open "$app"
  sleep 3
  # WebKit's buttons carry their text as name, title or description.
  if osascript > "$out/click.log" 2>&1 <<'APPLESCRIPT'
tell application "System Events" to tell process "nightmill"
  set seen to {}
  set frontmost to true
  try
    set value of attribute "AXEnhancedUserInterface" to true
  end try
  if (count of windows) is 0 then error "no window shown"
  repeat with e in (entire contents of window 1)
    try
      if role of e is "AXButton" then
        set label to ""
        try
          set label to (name of e) as text
        end try
        if label is "" or label is "missing value" then
          try
            set label to (description of e) as text
          end try
        end if
        if label is "" or label is "missing value" then
          try
            set label to (value of attribute "AXTitle" of e) as text
          end try
        end if
        if label is "Install and restart" then
          click e
          return "clicked"
        end if
        set end of seen to label
      else if (count of seen) < 25 then
        set end of seen to "(" & (role of e as text) & ")"
      end if
    end try
  end repeat
  set AppleScript's text item delimiters to ", "
  error ((count of windows) as text) & " windows, no Install and restart among: " & (seen as text)
end tell
APPLESCRIPT
  then
    sleep 20
    grep -q "^update GET /updates/nightmill-macos.app.tar.gz" "$out/requests.log" ||
      fail "the app did not download the update"
    after=$(pgrep -x nightmill-desktop || true)
    [ -n "$after" ] && [ "$after" != "$before" ] || fail "the app did not start again after the update"
    screencapture -x "$out/screen.png" || true
    echo "The update was downloaded, checked, installed, and the app started again."
  else
    echo "::warning title=smoke::could not click Install and restart: $(tr '\n' ' ' < "$out/click.log")"
  fi
fi
cat "$out/app.log" "$out/requests.log"
