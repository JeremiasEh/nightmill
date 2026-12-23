import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BackupCopies, type CopyTarget, S3Target } from "./backup-copies.js";
import { decryptCopy } from "./copy-crypto.js";
import { type ObjectSource, S3Error } from "./s3.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const secretsKey = randomBytes(32);

class FakeTarget implements CopyTarget {
  readonly where = "fake://backups/";
  readonly objects = new Map<string, Buffer>();
  failing: Error | undefined;

  async list() {
    if (this.failing) throw this.failing;
    return [...this.objects.keys()];
  }
  async put(name: string, source: ObjectSource) {
    const parts: Buffer[] = [];
    for await (const part of source.open()) parts.push(Buffer.from(part));
    this.objects.set(name, Buffer.concat(parts));
  }
  async get(name: string) {
    return this.objects.get(name);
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
    target.objects.set(`${backup(1)}.enc`, Buffer.from("already there"));
    target.objects.set(backup(9), Buffer.from("not ours: not encrypted by nightmill"));
    target.objects.set("notes.txt", Buffer.from("not ours"));
    const copies = new BackupCopies({ directory, target, keep: 3, secretsKey, logger });

    const status = await copies.run();
    expect([...target.objects.keys()].sort()).toEqual([
      "before-restore-20261202T120000Z.dump.enc",
      `${backup(2)}.enc`,
      `${backup(3)}.enc`,
      backup(9),
      "notes.txt",
    ]);
    const copy = target.objects.get(`${backup(3)}.enc`) ?? Buffer.alloc(0);
    expect(copy.includes(backup(3))).toBe(false);
    const parts: Buffer[] = [];
    for await (const part of decryptCopy([copy], backup(3), secretsKey)) parts.push(part);
    expect(Buffer.concat(parts).toString()).toBe(backup(3));
    expect(status).toMatchObject({
      where: "fake://backups/",
      keep: 3,
      copies: [
        { name: `${backup(3)}.enc`, at: "2026-12-03T03:00:00Z" },
        { name: "before-restore-20261202T120000Z.dump.enc", at: "2026-12-02T12:00:00Z" },
        { name: `${backup(2)}.enc`, at: "2026-12-02T03:00:00Z" },
      ],
    });
    expect(status.error).toBeUndefined();
    expect(status.checkedAt).toBeDefined();
  });

  it("does not copy what it would remove right after", async () => {
    const directory = await directoryWith([backup(1), backup(2)]);
    const target = new FakeTarget();
    target.objects.set(`${backup(5)}.enc`, Buffer.from("newer"));
    target.objects.set(`${backup(6)}.enc`, Buffer.from("newer"));
    const puts: string[] = [];
    const put = target.put.bind(target);
    target.put = async (name, source) => {
      puts.push(name);
      await put(name, source);
    };
    await new BackupCopies({ directory, target, keep: 2, secretsKey, logger }).run();
    expect(puts).toEqual([]);
    expect([...target.objects.keys()].sort()).toEqual([`${backup(5)}.enc`, `${backup(6)}.enc`]);
  });

  it("says why it could not copy, until it can", async () => {
    const directory = await directoryWith([backup(1)]);
    const target = new FakeTarget();
    target.failing = new S3Error("s3.example.com answered 403 AccessDenied", 403, "AccessDenied");
    const copies = new BackupCopies({ directory, target, keep: 3, secretsKey, logger });
    expect((await copies.run()).error).toBe("s3.example.com answered 403 AccessDenied");
    expect(copies.status().error).toBeDefined();
    target.failing = undefined;
    expect((await copies.run()).error).toBeUndefined();
  });

  it("runs one copy at a time", async () => {
    const directory = await directoryWith([backup(1)]);
    const copies = new BackupCopies({
      directory,
      target: new FakeTarget(),
      keep: 3,
      secretsKey,
      logger,
    });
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
      put: async (key: string) => void calls.push(`put ${key}`),
      putText: async (key: string) => void calls.push(`put ${key}`),
      get: async (key: string) => {
        calls.push(`get ${key}`);
        return Buffer.from("x");
      },
      delete: async (key: string) => void calls.push(`delete ${key}`),
    };
    const target = new S3Target(bucket, { bucket: "acme" }, "nightmill/");
    expect(target.where).toBe("s3://acme/nightmill/");
    expect(await target.list()).toEqual(["a.dump"]);
    await target.put("b.dump", { bytes: 0, open: () => [] });
    expect(await target.get("a.dump")).toEqual(Buffer.from("x"));
    await target.delete("a.dump");
    await target.check();
    expect(calls).toEqual([
      "list nightmill/",
      "put nightmill/b.dump",
      "get nightmill/a.dump",
      "delete nightmill/a.dump",
      "put nightmill/.nightmill-check",
      "list nightmill/",
      "delete nightmill/.nightmill-check",
    ]);
  });
});
