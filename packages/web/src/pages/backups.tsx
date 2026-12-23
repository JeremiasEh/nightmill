import type { BackupsView, BackupView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { backupsQuery } from "../lib/api.js";
import { formatAge, formatBytes, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";
import { BackupCopies } from "./backup-copies.js";
import { SecretsDownload } from "./secrets-download.js";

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
  const copied = data.copies?.error === undefined;
  return { view: data, now, ...state, done: state.fresh && state.failed === undefined && copied };
}

const KINDS: Record<BackupView["kind"], string> = {
  backup: "",
  "before-restore": "before a restore",
  failed: "did not restore",
};

/** The commands for this installation: Compose, or the Helm chart. */
function commandsOf({ kubernetes, copies }: BackupsView) {
  if (kubernetes === undefined) {
    return {
      logs: "docker compose logs backup",
      now: "docker compose run --rm backup now",
      restore: (file: string) =>
        `docker compose stop server backup\ndocker compose run --rm backup restore ${file}\ndocker compose start server backup`,
      restoreNote:
        "The database as it is now is backed up first, and replaced only if the backup restores in full.",
      where: copies ? (
        <>
          They are in <code>backups/</code>, and copied elsewhere. Keep <code>config/</code> and{" "}
          <code>secrets/</code> elsewhere too: they hold the keys, and are not copied.
        </>
      ) : (
        <>
          They are in <code>backups/</code>, on the same disk as nightmill. Copy them elsewhere
          regularly, together with <code>config/</code> and <code>secrets/</code>, which hold the
          keys.
        </>
      ),
    };
  }
  const { namespace, release, deployment } = kubernetes;
  const exec = `kubectl -n ${namespace}`;
  const fullname = deployment.replace(/-server$/, "");
  return {
    logs: `${exec} logs deploy/${deployment} -c backup`,
    now: `${exec} exec deploy/${deployment} -c backup -- sh /etc/nightmill/backup.sh now`,
    restore: (file: string) =>
      `helm upgrade ${release} <chart> -n ${namespace} --reuse-values --set backup.restore=${file}`,
    restoreNote:
      'The server restarts and restores it once before it starts, after a backup of the database as it is. Then set backup.restore back to "".',
    where: copies ? (
      <>
        They are on the server's volume, <code>{fullname}-data</code>, and copied elsewhere. Keep
        the Secret <code>{fullname}-internal</code> elsewhere too: it holds the keys, and is not
        copied.
      </>
    ) : (
      <>
        They are on the server's volume, <code>{fullname}-data</code>. Copy them elsewhere
        regularly, together with the Secret <code>{fullname}-internal</code>, which holds the keys.
      </>
    ),
  };
}

export function Backups({
  view,
  now,
  latest,
  failed,
  fresh,
}: NonNullable<ReturnType<typeof useBackups>>) {
  const commands = commandsOf(view);
  return (
    <>
      {failed && (
        <p role="alert" className="text-destructive">
          The latest backup, {formatAge(failed.at, now)}, did not restore, so it does not count. The
          backups' log says why: <code>{commands.logs}</code>
        </p>
      )}
      {latest === undefined ? (
        <p>
          No backup yet. nightmill backs up its database once a day; to make one now:{" "}
          <code>{commands.now}</code>
        </p>
      ) : fresh ? (
        <p>
          nightmill backs up its database every day, and checks each backup by restoring it. The
          latest: {formatAge(latest.at, now)}, {formatBytes(latest.bytes)}.
        </p>
      ) : (
        <p role="alert" className="text-destructive">
          The latest backup is from {formatAge(latest.at, now)}. Do backups still run? Their log:{" "}
          <code>{commands.logs}</code>
        </p>
      )}
      <p className="text-muted-foreground">{commands.where}</p>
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
      <BackupCopies view={view} now={now} />
      <SecretsDownload kubernetes={view.kubernetes !== undefined} />
      <details>
        <summary className="cursor-pointer">Restoring a backup</summary>
        <pre className="relative mt-2 overflow-x-auto rounded bg-muted p-2 text-xs">
          {commands.restore(latest?.name ?? "nightmill-<time>.dump")}
        </pre>
        <p className="mt-2 text-muted-foreground">{commands.restoreNote}</p>
      </details>
    </>
  );
}
