#!/usr/bin/env bash
# Fails if packages/db/src/schema.ts has changes that no migration covers.
# Generates into the real folder, compares with a backup and always restores
# the backup afterwards, so the working tree is left exactly as it was.
# Needs a prior `pnpm build` (drizzle-kit loads @nightmill/core from dist).
set -euo pipefail

cd "$(dirname "$0")/.."
migrations=packages/db/migrations
backup="$(mktemp -d)"
cp -a "$migrations/." "$backup/"
restore() {
  rm -rf "$migrations"
  mkdir -p "$migrations"
  cp -a "$backup/." "$migrations/"
  rm -rf "$backup"
}
trap restore EXIT

pnpm --filter @nightmill/db db:generate --name check >/dev/null

if ! diff -r "$backup" "$migrations" >/dev/null; then
  diff -rq "$backup" "$migrations" || true
  echo
  echo "The database schema changed without a migration."
  echo "Run 'pnpm db:generate --name <change>' and commit the result."
  exit 1
fi
echo "Migrations are in sync with the schema."
