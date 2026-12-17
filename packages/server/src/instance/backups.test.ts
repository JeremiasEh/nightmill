import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listBackups } from "./backups.js";

describe("listBackups", () => {
  const directories: string[] = [];
  afterAll(() => Promise.all(directories.map((d) => rm(d, { recursive: true, force: true }))));

  it("reads what deploy/backup.sh writes, newest first, and nothing else", async () => {
    const directory = await mkdtemp(join(tmpdir(), "backups-"));
    directories.push(directory);
    await writeFile(join(directory, "nightmill-20260101T030000Z.dump"), "12345");
    await writeFile(join(directory, "nightmill-20260102T030000Z.dump.failed"), "1");
    await writeFile(join(directory, "before-restore-20260103T120000Z.dump"), "123");
    await writeFile(join(directory, "nightmill-20260104T030000Z.dump.part"), "");
    await writeFile(join(directory, "notes.txt"), "");
    await writeFile(join(directory, "nightmill-20261399T030000Z.dump"), "");
    await mkdir(join(directory, "nightmill-20260105T030000Z.dump"));

    expect(await listBackups(directory)).toEqual([
      {
        name: "before-restore-20260103T120000Z.dump",
        kind: "before-restore",
        at: "2026-01-03T12:00:00.000Z",
        bytes: 3,
      },
      {
        name: "nightmill-20260102T030000Z.dump.failed",
        kind: "failed",
        at: "2026-01-02T03:00:00.000Z",
        bytes: 1,
      },
      {
        name: "nightmill-20260101T030000Z.dump",
        kind: "backup",
        at: "2026-01-01T03:00:00.000Z",
        bytes: 5,
      },
    ]);
  });

  it("knows no backups where there is no directory for them", async () => {
    expect(await listBackups(join(tmpdir(), "no-such-backups-here"))).toBeUndefined();
  });
});
