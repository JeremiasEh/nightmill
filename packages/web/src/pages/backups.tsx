import type { BackupsView, BackupView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { backupsQuery } from "../lib/api.js";
import { formatAge, formatBytes, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

/** A day, and some slack for a backup that takes long or a computer that slept. */
const FRESH_MS = 26 * 3600_000;

interface State {
  latest?: BackupView | undefined;
  /** Newer than the latest that counts. */
  failed?: BackupView | undefined;
  fresh: boolean;
}

function stateOf({ backups }: BackupsView, now: number): State {
  const latest = backups.find(({ kind }) => kind === "backup");
  const failed = backups.find(
    ({ kind, at }) => kind === "failed" && (latest === undefined || at > latest.at),
  );
  const fresh = latest !== undefined && now - Date.parse(latest.at) < FRESH_MS;
  return { latest, failed, fresh };
}

/** The backups the deployment makes itself; `tracked: false` where it makes none. */
export function useBackups() {
  const now = useNow(60_000);
  const { data } = useQuery(backupsQuery);
  if (!data?.tracked) return undefined;
  const state = stateOf(data, now);
  return { view: data, now, ...state, done: state.fresh && state.failed === undefined };
}

const KINDS: Record<BackupView["kind"], string> = {
  backup: "",
  "before-restore": "before a restore",
  failed: "did not restore",
};

export function Backups({
  view,
  now,
  latest,
  failed,
  fresh,
}: NonNullable<ReturnType<typeof useBackups>>) {
  return (
    <>
      {failed && (
        <p role="alert" className="text-destructive">
          The latest backup, {formatAge(failed.at, now)}, did not restore, so it does not count. The
          backup service's log says why: <code>docker compose logs backup</code>
        </p>
      )}
      {latest === undefined ? (
        <p>
          No backup yet. nightmill backs up its database every day at 03:00 UTC; to make one now:{" "}
          <code>docker compose run --rm backup now</code>
        </p>
      ) : fresh ? (
        <p>
          nightmill backs up its database every day, and checks each backup by restoring it. The
          latest: {formatAge(latest.at, now)}, {formatBytes(latest.bytes)}.
        </p>
      ) : (
        <p role="alert" className="text-destructive">
          The latest backup is from {formatAge(latest.at, now)}. Is the backup service running?{" "}
          <code>docker compose ps backup</code>
        </p>
      )}
      <p className="text-muted-foreground">
        They are in <code>backups/</code>, on the same disk as nightmill. Copy them elsewhere
        regularly, together with <code>config/</code> and <code>secrets/</code>, which hold the
        keys.
      </p>
      {view.backups.length > 0 && (
        <table className="w-full max-w-md">
          <tbody>
            {view.backups.slice(0, 5).map((backup) => (
              <tr key={backup.name} className="border-t">
                <td className="py-1 pr-3">{formatDateTime(backup.at)}</td>
                <td className="py-1 pr-3 text-right text-muted-foreground">
                  {formatBytes(backup.bytes)}
                </td>
                <td className={backup.kind === "failed" ? "py-1 text-destructive" : "py-1"}>
                  {KINDS[backup.kind]}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details>
        <summary className="cursor-pointer">Restoring a backup</summary>
        <pre className="mt-2 overflow-x-auto rounded bg-muted p-2 text-xs">
          {`docker compose stop server backup
docker compose run --rm backup restore ${latest?.name ?? "nightmill-<time>.dump"}
docker compose start server backup`}
        </pre>
        <p className="mt-2 text-muted-foreground">
          The database as it is now is backed up first, and replaced only if the backup restores in
          full.
        </p>
      </details>
    </>
  );
}
