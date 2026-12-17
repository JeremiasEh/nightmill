import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * Copies of backups, encrypted before they leave the server.
 *
 * A copy is `MAGIC`, a random salt, and the backup in chunks of `CHUNK`
 * bytes, each sealed with AES-256-GCM: the STREAM construction, as in age
 * and Tink. The key of a copy comes from `secrets_key`, its salt and the
 * backup's name, so a copy cannot pass for another; each chunk's nonce holds
 * its number and whether it is the last, so chunks cannot be reordered,
 * dropped or cut off unnoticed.
 */
const MAGIC = Buffer.from("nightmill-copy-1\n");
const SALT = 32;
const TAG = 16;
export const CHUNK = 64 * 1024;
const HEADER = MAGIC.length + SALT;

/** The name of an encrypted copy: the backup's, and this. */
export const ENCRYPTED = ".enc";

/** Not a copy, damaged, changed, or not for this key and name. */
export class CopyDecryptionError extends Error {}

function keyOf(secretsKey: Buffer, salt: Buffer, name: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secretsKey, salt, `nightmill backup copy ${name}`, 32));
}

function nonceOf(index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(index, 7);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/** How large the copy of a backup of `bytes` is. */
export function encryptedBytes(bytes: number): number {
  const chunks = Math.max(1, Math.ceil(bytes / CHUNK));
  return HEADER + bytes + chunks * TAG;
}

/**
 * The copy of the file at `path`, as often as it is read: the same salt
 * gives the same bytes, so they can be hashed first and then sent.
 */
export function encryptedFile(path: string, name: string, secretsKey: Buffer, size: number) {
  const salt = randomBytes(SALT);
  const key = keyOf(secretsKey, salt, name);
  return {
    bytes: encryptedBytes(size),
    async *open(): AsyncGenerator<Buffer> {
      yield Buffer.concat([MAGIC, salt]);
      let index = 0;
      let done = 0;
      for await (const chunk of chunked(createReadStream(path, { highWaterMark: CHUNK }), CHUNK)) {
        done += chunk.length;
        const last = done >= size;
        yield seal(key, index++, last, chunk);
        if (last) return;
      }
      // An empty file still has its last chunk.
      if (index === 0) yield seal(key, 0, true, Buffer.alloc(0));
      else if (done < size) throw new Error(`${path} became shorter while it was read`);
    },
  };
}

function seal(key: Buffer, index: number, last: boolean, plain: Buffer): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, nonceOf(index, last));
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** The backup in a copy, from its bytes; throws `CopyDecryptionError` unless all is intact. */
export async function* decryptCopy(
  source: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
  name: string,
  secretsKey: Buffer,
): AsyncGenerator<Buffer> {
  let key: Buffer | undefined;
  let index = 0;
  let pending: Buffer | undefined;
  const open = (sealed: Buffer, last: boolean): Buffer => {
    if (key === undefined) throw new CopyDecryptionError("not a copy of a backup");
    const decipher = createDecipheriv("aes-256-gcm", key, nonceOf(index++, last));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
    try {
      return Buffer.concat([
        decipher.update(sealed.subarray(0, sealed.length - TAG)),
        decipher.final(),
      ]);
    } catch {
      throw new CopyDecryptionError(
        `the copy does not decrypt: changed, cut off, not of ${name}, or of another secrets_key`,
      );
    }
  };
  for await (const block of chunked(source, CHUNK + TAG, HEADER)) {
    if (key === undefined) {
      if (block.length < HEADER || !block.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new CopyDecryptionError("not a copy of a backup, or of a newer nightmill");
      }
      key = keyOf(secretsKey, block.subarray(MAGIC.length, HEADER), name);
      continue;
    }
    // Only the chunk at the end is the last.
    if (pending !== undefined) yield open(pending, false);
    pending = block;
  }
  if (pending === undefined) throw new CopyDecryptionError("the copy is cut off");
  yield open(pending, true);
}

/** The bytes again, in blocks of `size`; the first of `first`, the last as long as it is. */
async function* chunked(
  source: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
  size: number,
  first = size,
): AsyncGenerator<Buffer> {
  let buffered: Buffer[] = [];
  let length = 0;
  let want = first;
  for await (const piece of source) {
    const bytes = typeof piece === "string" ? Buffer.from(piece) : piece;
    buffered.push(bytes);
    length += bytes.length;
    while (length >= want) {
      const all = Buffer.concat(buffered);
      yield all.subarray(0, want);
      buffered = [all.subarray(want)];
      length -= want;
      want = size;
    }
  }
  if (length > 0) yield Buffer.concat(buffered);
}
