import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BackupCopies, type CopyTarget, S3Target } from "./backup-copies.js";
import { S3Error } from "./s3.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

class FakeTarget implements CopyTarget {
  readonly where = "fake://backups/";
  readonly objects = new Map<string, string>();
  failing: Error | undefined;

  async list() {
    if (this.failing) throw this.failing;
    return [...this.objects.keys()];
  }
  async put(name: string, path: string) {
    this.objects.set(name, await readFile(path, "utf8"));
  }
  async delete(name: string) {
    this.objects.delete(name);
  }
  async check() {}
}

const backup = (day: number) => `nightmill-202612${String(day).padStart(2, "0")}T030000Z.dump`;

async function directoryWith(names: string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "copies-"));
  for (const name of names) await writeFile(join(directory, name), name);
  return directory;
}

describe("BackupCopies", () => {
  it("copies what is missing there, and keeps the latest", async () => {
    const directory = await directoryWith([
      backup(1),
      backup(2),
      backup(3),
      `${backup(4)}.failed`,
      "before-restore-20261202T120000Z.dump",
      ".unchecked-nightmill-20261205T030000Z.dump",
    ]);
    const target = new FakeTarget();
    target.objects.set(backup(1), "already there");
    target.objects.set("notes.txt", "not ours");
    const copies = new BackupCopies({ directory, target, keep: 3, logger });

    const status = await copies.run();
    expect([...target.objects.keys()].sort()).toEqual([
      "before-restore-20261202T120000Z.dump",
      backup(2),
      backup(3),
      "notes.txt",
    ]);
    expect(target.objects.get(backup(3))).toBe(backup(3));
    expect(status).toMatchObject({
      where: "fake://backups/",
      keep: 3,
      copies: [
        { name: backup(3), at: "2026-12-03T03:00:00Z" },
        { name: "before-restore-20261202T120000Z.dump", at: "2026-12-02T12:00:00Z" },
        { name: backup(2), at: "2026-12-02T03:00:00Z" },
      ],
    });
    expect(status.error).toBeUndefined();
    expect(status.checkedAt).toBeDefined();
  });

  it("does not copy what it would remove right after", async () => {
    const directory = await directoryWith([backup(1), backup(2)]);
    const target = new FakeTarget();
    target.objects.set(backup(5), "newer");
    target.objects.set(backup(6), "newer");
    const puts: string[] = [];
    const put = target.put.bind(target);
    target.put = async (name, path) => {
      puts.push(name);
      await put(name, path);
    };
    await new BackupCopies({ directory, target, keep: 2, logger }).run();
    expect(puts).toEqual([]);
    expect([...target.objects.keys()].sort()).toEqual([backup(5), backup(6)]);
  });

  it("says why it could not copy, until it can", async () => {
    const directory = await directoryWith([backup(1)]);
    const target = new FakeTarget();
    target.failing = new S3Error("s3.example.com answered 403 AccessDenied", 403, "AccessDenied");
    const copies = new BackupCopies({ directory, target, keep: 3, logger });
    expect((await copies.run()).error).toBe("s3.example.com answered 403 AccessDenied");
    expect(copies.status().error).toBeDefined();
    target.failing = undefined;
    expect((await copies.run()).error).toBeUndefined();
  });

  it("runs one copy at a time", async () => {
    const directory = await directoryWith([backup(1)]);
    const copies = new BackupCopies({ directory, target: new FakeTarget(), keep: 3, logger });
    const first = copies.run();
    expect(copies.run()).toBe(first);
    await first;
  });
});

describe("S3Target", () => {
  it("keeps to its folder, and checks by writing, listing and deleting", async () => {
    const calls: string[] = [];
    const bucket = {
      list: async (prefix: string) => {
        calls.push(`list ${prefix}`);
        return [
          { key: "nightmill/a.dump", bytes: 1 },
          { key: "nightmill/old/b.dump", bytes: 1 },
        ];
      },
      putFile: async (key: string) => void calls.push(`put ${key}`),
      putText: async (key: string) => void calls.push(`put ${key}`),
      delete: async (key: string) => void calls.push(`delete ${key}`),
    };
    const target = new S3Target(bucket, { bucket: "acme" }, "nightmill/");
    expect(target.where).toBe("s3://acme/nightmill/");
    expect(await target.list()).toEqual(["a.dump"]);
    await target.put("b.dump", "/x");
    await target.delete("a.dump");
    await target.check();
    expect(calls).toEqual([
      "list nightmill/",
      "put nightmill/b.dump",
      "delete nightmill/a.dump",
      "put nightmill/.nightmill-check",
      "list nightmill/",
      "delete nightmill/.nightmill-check",
    ]);
  });
});
