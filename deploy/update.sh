#!/bin/sh
# Updates nightmill to the latest release, if there is a newer one: backs up the
# database, then runs that release's installer, which checks its download
# against its checksum and keeps the configuration and the secrets.
#
#   ./update.sh            update now, if a newer release is out
#   ./update.sh --nightly  update by itself every night (a line in your crontab)
#   ./update.sh --off      stop updating by itself
#
# It runs on the host, as the user who installed nightmill: nightmill itself
# gets no hold on Docker. Every run is logged to update.log next to deploy/.
set -eu

deploy=$(cd "$(dirname "$0")" && pwd)
home=$(dirname "$deploy")
releases=https://github.com/JeremiasEh/nightmill/releases
latest_url=${NIGHTMILL_LATEST_URL:-https://api.github.com/repos/JeremiasEh/nightmill/releases/latest}
marker="# nightmill: update every night"

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { say "nightmill: $*" >&2; exit 1; }

# Prints the three numbers of a version such as 1.2.3 (a suffix such as -rc.1 is left out).
numbers() {
  v=${1%%-*}
  case $v in *[!0-9.]* | *..* | .* | *.) return 1 ;; esac
  major=${v%%.*} rest=${v#*.}
  case $rest in *.*) ;; *) return 1 ;; esac
  minor=${rest%%.*} patch=${rest#*.}
  case $patch in "" | *.*) return 1 ;; esac
  echo "$major $minor $patch"
}

# Whether $1 is a newer version than $2.
newer() {
  a=$(numbers "$1") && b=$(numbers "$2") || return 1
  set -- $a $b
  [ "$1" -gt "$4" ] && return 0
  [ "$1" -lt "$4" ] && return 1
  [ "$2" -gt "$5" ] && return 0
  [ "$2" -lt "$5" ] && return 1
  [ "$3" -gt "$6" ]
}

nightly() {
  command -v crontab >/dev/null || fail "there is no crontab here; run $deploy/update.sh from a timer of your own"
  case $deploy$PATH${NIGHTMILL_VM_PROFILE:-} in *"'"* | *"%"*) fail "cannot schedule with ' or % in the directory, PATH or NIGHTMILL_VM_PROFILE" ;; esac
  line="30 4 * * * PATH='$PATH' NIGHTMILL_VM_PROFILE='${NIGHTMILL_VM_PROFILE:-nightmill}' /bin/sh '$deploy/update.sh' --log $marker"
  others=$(crontab -l 2>/dev/null | grep -vF "$marker" || true)
  printf '%s\n' "$others" "$line" | sed '/^$/d' | crontab -
  echo "nightmill updates itself every night at 04:30, if a new release is out; see $home/update.log."
  echo "To stop it: $deploy/update.sh --off"
}

off() {
  command -v crontab >/dev/null || { echo "nightmill does not update itself."; return; }
  others=$(crontab -l 2>/dev/null | grep -vF "$marker" || true)
  printf '%s\n' "$others" | sed '/^$/d' | crontab -
  echo "nightmill no longer updates itself. To update: $deploy/update.sh"
}

update() {
  installed=$(sed -n 's/^NIGHTMILL_VERSION=//p' "$deploy/release.env" 2>/dev/null || true)
  [ -n "$installed" ] || fail "this nightmill is not installed from a release; update a checkout with git pull"
  answer=$(curl -fsSL --proto '=https,file' --max-time 30 -H 'Accept: application/vnd.github+json' "$latest_url") ||
    fail "cannot ask GitHub for the latest release"
  latest=$(printf '%s' "$answer" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\([0-9]\{1,6\}\.[0-9]\{1,6\}\.[0-9]\{1,6\}\)".*/\1/p' | head -n 1)
  [ -n "$latest" ] || fail "GitHub's answer names no release version"
  if ! newer "$latest" "$installed"; then
    say "nightmill $installed is the latest release"
    return
  fi
  say "updating nightmill $installed to $latest"
  # One at a time, also if a night's run takes long.
  lock="$home/.update.lock"
  mkdir "$lock" 2>/dev/null || fail "another update is going on ($lock)"
  work=$(mktemp -d)
  trap 'rm -rf "$work"; rmdir "$lock"' EXIT

  compose="docker compose"
  if [ "$(uname)" = Darwin ]; then compose="docker --context colima-${NIGHTMILL_VM_PROFILE:-nightmill} compose"; fi
  say "backing up the database first"
  (cd "$deploy" && $compose run --rm backup now) || fail "the backup failed; nothing was changed"

  installer_url=${NIGHTMILL_INSTALLER_URL:-$releases/download/v$latest/install.sh}
  curl -fsSL --proto '=https,file' --max-time 120 -o "$work/install.sh" "$installer_url" ||
    fail "cannot download $installer_url; nothing was changed"
  NIGHTMILL_HOME=$home sh "$work/install.sh" </dev/null || fail "the installer of $latest failed"
  say "nightmill $latest is running"
}

case ${1:-} in
  --nightly) nightly ;;
  --off) off ;;
  --log)
    # From the crontab: into update.log, which keeps about the last 1 MB.
    log="$home/update.log"
    if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt 1000000 ]; then tail -c 500000 "$log" > "$log.new" && mv "$log.new" "$log"; fi
    update >> "$log" 2>&1
    ;;
  "") update ;;
  *) sed -n '6,8p' "$0" | sed 's/^#   //' >&2; exit 2 ;;
esac
