import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { BackupCopies, S3Target } from "./backup-copies.js";
import { S3Bucket } from "./s3.js";

/**
 * Against real S3-compatible storage: NIGHTMILL_TEST_S3 names a JSON file
 * with endpoint, region, bucket, pathStyle, accessKeyId and secretAccessKey.
 */
const file = process.env.NIGHTMILL_TEST_S3;
const settings =
  file === undefined
    ? undefined
    : (JSON.parse(readFileSync(file, "utf8")) as {
        endpoint: string;
        region: string;
        bucket: string;
        pathStyle: boolean;
        accessKeyId: string;
        secretAccessKey: string;
      });

describe.skipIf(settings === undefined)("S3Bucket against real storage", () => {
  // Without settings, the tests are skipped, but this still runs: a stand-in secret.
  const {
    accessKeyId = "",
    secretAccessKey = "unset",
    ...location
  } = settings ?? {
    endpoint: "",
    region: "",
    bucket: "",
    pathStyle: true,
  };
  const bucket = new S3Bucket(location, {
    accessKeyId,
    secretAccessKey: new Secret(secretAccessKey),
  });
  const prefix = `test-${Date.now()}/`;

  it("uploads, lists and deletes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "s3-"));
    const path = join(directory, "a.dump");
    await writeFile(path, Buffer.alloc(3 * 1024 * 1024, 7));
    await bucket.putFile(`${prefix}nightmill-a b+c.dump`, path);
    await bucket.putText(`${prefix}check`, "nightmill");
    expect(await bucket.list(prefix)).toEqual([
      { key: `${prefix}check`, bytes: 9 },
      { key: `${prefix}nightmill-a b+c.dump`, bytes: 3 * 1024 * 1024 },
    ]);
    await bucket.delete(`${prefix}nightmill-a b+c.dump`);
    await bucket.delete(`${prefix}check`);
    expect(await bucket.list(prefix)).toEqual([]);
  });

  it("is refused with a wrong key", async () => {
    const wrong = new S3Bucket(location, { accessKeyId, secretAccessKey: new Secret("wrong") });
    await expect(wrong.list(prefix)).rejects.toMatchObject({ status: 403 });
  });

  it("copies backups there, and keeps the latest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "copies-"));
    for (const day of ["01", "02", "03"]) {
      await writeFile(join(directory, `nightmill-202612${day}T030000Z.dump`), day);
    }
    const target = new S3Target(bucket, location, `${prefix}copies/`);
    await target.check();
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const status = await new BackupCopies({
      directory,
      target,
      keep: 2,
      secretsKey: randomBytes(32),
      logger,
    }).run();
    expect(status.error).toBeUndefined();
    expect((await bucket.list(`${prefix}copies/`)).map((object) => object.key).sort()).toEqual([
      `${prefix}copies/nightmill-20261202T030000Z.dump.enc`,
      `${prefix}copies/nightmill-20261203T030000Z.dump.enc`,
    ]);
    for (const name of await target.list()) await target.delete(name);
  });
});
