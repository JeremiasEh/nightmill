#!/bin/sh
# Backups of nightmill's database, run by the `backup` service of compose.yaml,
# or next to the server on Kubernetes, with the tools of the PostgreSQL it backs
# up. Each backup is checked by restoring it into a scratch database.
#
#   schedule         every day at NIGHTMILL_BACKUP_AT (UTC, default 03:00);
#                    keeps the latest NIGHTMILL_BACKUP_KEEP (default 14)
#   now              one backup, now
#   check <file>     restores a backup into a scratch database, and drops it
#   restore <file>   replaces the database with a backup, after a backup of
#                    the database as it is; stop the server and backup first
#   restore-once <file>  the same, unless this file was restored before: for
#                    Kubernetes, where it runs before the server starts
set -eu
dir=/backups
db=${PGDATABASE:-nightmill}
at=${NIGHTMILL_BACKUP_AT:-03:00}
keep=${NIGHTMILL_BACKUP_KEEP:-14}
PGPASSWORD=$(cat /run/secrets/postgres_password)
PGOPTIONS='-c client_min_messages=warning'
export PGPASSWORD PGOPTIONS

fail() {
  echo "backup: $*" >&2
  exit 1
}
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# The scratch databases are named after the database, so that two instances
# on one PostgreSQL do not meet.
scratch() { psql -d postgres -q -v ON_ERROR_STOP=1 -c "$1" >/dev/null; }

# Restores $1 into the empty database $2. Says what it holds.
restore_into() {
  scratch "drop database if exists \"$2\" with (force)"
  scratch "create database \"$2\""
  if ! pg_restore --no-owner --exit-on-error -d "$2" "$1"; then
    scratch "drop database \"$2\" with (force)"
    return 1
  fi
  tables=$(psql -d "$2" -tAc "select count(*) from information_schema.tables where table_schema = 'public'")
  [ "$tables" -gt 0 ] || { scratch "drop database \"$2\""; echo "the backup holds no tables" >&2; return 1; }
}

check() {
  # A database of one's own, as on some hosted PostgreSQL, allows no scratch database.
  if [ "$(psql -d "$db" -tAc "select rolcreatedb or rolsuper from pg_roles where rolname = current_user")" != t ]; then
    pg_restore --list "$1" >/dev/null || return 1
    log "checked $(basename "$1" | sed "s/^\.unchecked-//"): the archive is whole; to restore it into a scratch database, the role $PGUSER needs CREATEDB"
    return 0
  fi
  restore_into "$1" "${db}_check" || return 1
  scratch "drop database \"${db}_check\""
  log "checked $(basename "$1" | sed "s/^\.unchecked-//"): it restores, with $tables tables"
}

# Dumps the database into $1, through a temporary file.
dump() {
  pg_dump --format=custom --compress=6 -d "$db" -f "$1.part" || { rm -f "$1.part"; return 1; }
  mv "$1.part" "$1"
}

now() {
  file=$dir/nightmill-$(date -u +%Y%m%dT%H%M%SZ).dump
  # Named as a backup only once it is checked: the server copies backups elsewhere.
  unchecked=$dir/.unchecked-$(basename "$file")
  rm -f "$dir"/.unchecked-*.dump # left by a backup that was stopped
  dump "$unchecked" || fail "the database could not be backed up"
  if ! check "$unchecked"; then
    mv "$unchecked" "$file.failed"
    fail "$(basename "$file") does not restore; kept as $(basename "$file").failed"
  fi
  mv "$unchecked" "$file"
  log "backed up to backups/$(basename "$file") ($(du -h "$file" | cut -f1))"
  # Only the scheduled and manual backups; the one before a restore stays.
  ls -1 "$dir"/nightmill-*.dump | sort -r | tail -n "+$((keep + 1))" | while read -r old; do
    rm -f "$old"
    log "removed backups/$(basename "$old")"
  done
}

# A sleep that a signal ends.
pause() {
  sleep "$1" &
  wait $!
}

schedule() {
  case $at in
    [0-2][0-9]:[0-5][0-9]) ;;
    *) fail "NIGHTMILL_BACKUP_AT is $at, not a time such as 03:00" ;;
  esac
  case $keep in
    '' | *[!0-9]* | 0) fail "NIGHTMILL_BACKUP_KEEP is $keep, not a number above 0" ;;
  esac
  log "backs up every day at $at UTC into backups/, and keeps the latest $keep"
  due=1$(echo "$at" | tr -d :)
  # Stops at once, not after a minute; a backup that is running is redone.
  trap 'exit 0' TERM INT
  while :; do
    # Also after a restart, or a computer that slept through the time.
    if [ "1$(date -u +%H%M)" -ge "$due" ] && ! ls "$dir/nightmill-$(date -u +%Y%m%d)T"*.dump >/dev/null 2>&1; then
      (now) || { log "next try in an hour"; pause 3600; }
    fi
    pause 60
  done
}

# A file in backups/, by name or path.
backup_file() {
  case $1 in
    */*) file=$1 ;;
    *) file=$dir/$1 ;;
  esac
  [ -f "$file" ] || fail "there is no backup $1 in backups/"
}

restore() {
  others=$(psql -d postgres -tAc "select count(*) from pg_stat_activity where datname = '$db' and pid <> pg_backend_pid()")
  [ "$others" = 0 ] || fail "the database is in use; stop the server and the scheduled backups first: docker compose stop server backup"
  restore_into "$file" "${db}_restoring" || fail "$(basename "$file") does not restore; the database is unchanged"
  before=$dir/before-restore-$(date -u +%Y%m%dT%H%M%SZ).dump
  dump "$before" || { scratch "drop database \"${db}_restoring\""; fail "the database could not be backed up first; it is unchanged"; }
  log "backed up the database as it was to backups/$(basename "$before")"
  scratch "alter database \"$db\" rename to \"${db}_replaced\""
  scratch "alter database \"${db}_restoring\" rename to \"$db\""
  scratch "drop database \"${db}_replaced\""
  log "restored $(basename "$file")"
}

case ${1:-} in
  schedule) schedule ;;
  now) now ;;
  check)
    [ $# = 2 ] || fail "which backup? check <file>"
    backup_file "$2"
    check "$file" || fail "$(basename "$file") does not restore"
    ;;
  restore)
    [ $# = 2 ] || fail "which backup? restore <file>"
    backup_file "$2"
    restore
    log "start them again: docker compose start server backup"
    ;;
  restore-once)
    [ $# = 2 ] || fail "which backup? restore-once <file>"
    marker=$dir/.restored-$(basename "$2")
    if [ -e "$marker" ]; then
      log "$(basename "$2") was restored before ($(cat "$marker")); remove backup.restore from the values"
      exit 0
    fi
    backup_file "$2"
    restore
    date -u +%Y-%m-%dT%H:%M:%SZ > "$marker"
    ;;
  *) sed -n '6,13s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
