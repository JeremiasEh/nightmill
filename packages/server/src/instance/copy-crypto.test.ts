import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHUNK,
  CopyDecryptionError,
  decryptCopy,
  encryptedBytes,
  encryptedFile,
} from "./copy-crypto.js";

const key = randomBytes(32);
const name = "nightmill-20261217T030000Z.dump";

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts);
}

/** Like a download: in pieces of any size. */
async function* pieces(bytes: Buffer, size: number): AsyncGenerator<Buffer> {
  for (let start = 0; start < bytes.length; start += size) {
    yield bytes.subarray(start, start + size);
  }
}

async function encrypt(plain: Buffer, as = name) {
  const directory = await mkdtemp(join(tmpdir(), "copy-"));
  const path = join(directory, "backup");
  await writeFile(path, plain);
  const copy = encryptedFile(path, as, key, plain.length);
  return { copy, bytes: await collect(copy.open()) };
}

describe("copies of backups", () => {
  it.each([0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 17])(
    "decrypt to the backup, %i bytes",
    async (size) => {
      const plain = randomBytes(size);
      const { copy, bytes } = await encrypt(plain);
      expect(bytes.length).toBe(copy.bytes);
      expect(bytes.length).toBe(encryptedBytes(size));
      if (size >= 64) expect(bytes.includes(plain.subarray(0, 64))).toBe(false);
      for (const piece of [1000, 7, CHUNK + 16]) {
        expect((await collect(decryptCopy(pieces(bytes, piece), name, key))).equals(plain)).toBe(
          true,
        );
      }
    },
  );

  it("are the same each time they are read, and differ from copy to copy", async () => {
    const plain = randomBytes(2 * CHUNK);
    const { copy, bytes } = await encrypt(plain);
    expect((await collect(copy.open())).equals(bytes)).toBe(true);
    expect((await encrypt(plain)).bytes.equals(bytes)).toBe(false);
  });

  it("do not decrypt when changed, cut off, renamed or under another key", async () => {
    const plain = randomBytes(2 * CHUNK + 5);
    const { bytes } = await encrypt(plain);
    const fails = async (copy: Buffer, as = name, secretsKey = key) => {
      const error = await collect(decryptCopy(pieces(copy, 4096), as, secretsKey)).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CopyDecryptionError);
    };
    const changed = Buffer.from(bytes);
    changed[100] = (changed[100] ?? 0) ^ 1;
    await fails(changed);
    // Cut off after a whole chunk: the one before the end is not the last.
    await fails(bytes.subarray(0, bytes.length - 5 - 16));
    await fails(bytes.subarray(0, 20));
    await fails(Buffer.alloc(0));
    await fails(bytes, "nightmill-20261216T030000Z.dump");
    await fails(bytes, name, randomBytes(32));
    await fails(Buffer.from("PGDMP not a copy at all, but long enough to be read as one"));
  });
});
