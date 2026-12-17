import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { BackupView } from "../api/types.js";

/** As deploy/backup.sh names them: `nightmill-<UTC time>.dump`, and so on. */
export const NAME =
  /^(nightmill|before-restore)-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump(\.failed)?$/;
/** Enough to see how they went; the directory has them all. */
const SHOWN = 30;

/**
 * The backups that the deployment made, newest first; none if this
 * installation has no such directory, where backups are turned off.
 */
export async function listBackups(
  directory: string,
  limit = SHOWN,
): Promise<BackupView[] | undefined> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const backups: BackupView[] = [];
  for (const name of names) {
    const match = NAME.exec(name);
    if (!match) continue;
    const [, prefix, year, month, day, hour, minute, second, failed] = match;
    const at = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    if (Number.isNaN(at.getTime())) continue;
    const info = await stat(join(directory, name)).catch(() => undefined);
    if (!info?.isFile()) continue;
    backups.push({
      name,
      kind: failed ? "failed" : prefix === "nightmill" ? "backup" : "before-restore",
      at: at.toISOString(),
      bytes: info.size,
    });
  }
  return backups.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
