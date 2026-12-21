import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * A download of the secrets directory, for a new host: encrypted with a
 * passphrase the administrator chooses, so that the file alone is of no use.
 *
 * The file is JSON. The key comes from the passphrase through scrypt, with a
 * salt of its own; the secrets are sealed with AES-256-GCM, and everything
 * else in the file is bound to them as additional data, so that none of it
 * can be changed unnoticed.
 */
export const SECRETS_FORMAT = "nightmill-secrets";
const VERSION = 1;
/** Long enough that guessing it costs more than it is worth, even offline. */
export const MIN_PASSPHRASE = 16;
export const MAX_PASSPHRASE = 1024;
/** About 128 MiB and a fraction of a second per try: RFC 7914's interactive cost, doubled. */
const KDF = { name: "scrypt", N: 2 ** 17, r: 8, p: 1 } as const;
const MAX_MEMORY = 256 * 1024 * 1024;
/**
 * What `setup.sh` makes again on a new host, and must match the copies the
 * other services have: not part of the download.
 */
const REMADE = new Set(["postgres_password", "runner_token"]);
/** As files in the secrets directory are named; Kubernetes adds `..data` and the like. */
const FILE_NAME = /^[a-z0-9][a-z0-9_.-]{0,99}$/;
/** More is not a secret, but a mistake. */
const MAX_FILE = 1024 * 1024;

export class SecretsFileError extends Error {}

export interface SecretFile {
  name: string;
  content: Buffer;
}

interface Header {
  format: typeof SECRETS_FORMAT;
  version: typeof VERSION;
  createdAt: string;
  /** The address of the instance it came from, to recognize the file. */
  from: string;
  names: string[];
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  nonce: string;
}

/** The secrets of the directory that cannot be made again, in order of their names. */
export async function readSecretFiles(directory: string): Promise<SecretFile[]> {
  const names = (await readdir(directory)).filter(
    (name) => FILE_NAME.test(name) && !REMADE.has(name),
  );
  const files: SecretFile[] = [];
  for (const name of names.sort()) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_FILE) continue;
    files.push({ name, content: await readFile(path) });
  }
  return files;
}

function deriveKey(passphrase: string, salt: Buffer, kdf: Pick<Header["kdf"], "N" | "r" | "p">) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      passphrase.normalize("NFC"),
      salt,
      32,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: MAX_MEMORY },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** The header as additional data: its fields in a fixed order. */
const additionalData = (header: Header) =>
  Buffer.from(
    JSON.stringify([
      header.format,
      header.version,
      header.createdAt,
      header.from,
      header.names,
      header.kdf.name,
      header.kdf.N,
      header.kdf.r,
      header.kdf.p,
      header.kdf.salt,
      header.nonce,
    ]),
  );

export function checkPassphrase(passphrase: string): void {
  if ([...passphrase].length < MIN_PASSPHRASE) {
    throw new SecretsFileError(`use a passphrase of at least ${MIN_PASSPHRASE} characters`);
  }
  if (passphrase.length > MAX_PASSPHRASE) throw new SecretsFileError("the passphrase is too long");
}

/** The file to download. */
export async function sealSecrets(
  files: readonly SecretFile[],
  passphrase: string,
  { from, now = new Date() }: { from: string; now?: Date },
): Promise<string> {
  checkPassphrase(passphrase);
  const salt = randomBytes(32);
  const nonce = randomBytes(12);
  const header: Header = {
    format: SECRETS_FORMAT,
    version: VERSION,
    createdAt: now.toISOString(),
    from,
    names: files.map(({ name }) => name),
    kdf: { ...KDF, salt: salt.toString("base64") },
    nonce: nonce.toString("base64"),
  };
  const key = await deriveKey(passphrase, salt, KDF);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(additionalData(header));
  const plain = Buffer.from(
    JSON.stringify(
      Object.fromEntries(files.map(({ name, content }) => [name, content.toString("base64")])),
    ),
  );
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  plain.fill(0);
  return `${JSON.stringify({ ...header, ciphertext: sealed.toString("base64") }, null, 2)}\n`;
}

const wrongFile = () => new SecretsFileError("this is not a download of nightmill's secrets");

/** The secrets in a downloaded file; throws if the passphrase is wrong or the file was changed. */
export async function openSecrets(
  text: string,
  passphrase: string,
): Promise<{ createdAt: string; from: string; files: SecretFile[] }> {
  let parsed: Header & { ciphertext: string };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw wrongFile();
  }
  if (parsed?.format !== SECRETS_FORMAT) throw wrongFile();
  if (parsed.version !== VERSION) {
    throw new SecretsFileError(
      `version ${String(parsed.version)} of the file is unknown here: use a newer nightmill`,
    );
  }
  const { kdf } = parsed;
  // Not more work than this version makes, so that a file cannot make the server or a host busy.
  if (
    kdf?.name !== "scrypt" ||
    kdf.N !== KDF.N ||
    kdf.r !== KDF.r ||
    kdf.p !== KDF.p ||
    typeof parsed.nonce !== "string" ||
    typeof parsed.ciphertext !== "string" ||
    !Array.isArray(parsed.names)
  ) {
    throw wrongFile();
  }
  const header: Header = {
    format: parsed.format,
    version: parsed.version,
    createdAt: String(parsed.createdAt),
    from: String(parsed.from),
    names: parsed.names.map(String),
    kdf: { name: "scrypt", N: kdf.N, r: kdf.r, p: kdf.p, salt: String(kdf.salt) },
    nonce: parsed.nonce,
  };
  const sealed = Buffer.from(parsed.ciphertext, "base64");
  const nonce = Buffer.from(header.nonce, "base64");
  if (sealed.length < 16 || nonce.length !== 12) throw wrongFile();
  const key = await deriveKey(
    passphrase.normalize("NFC"),
    Buffer.from(header.kdf.salt, "base64"),
    kdf,
  );
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(additionalData(header));
  decipher.setAuthTag(sealed.subarray(-16));
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  } catch {
    throw new SecretsFileError("wrong passphrase, or the file was changed");
  }
  const contents = JSON.parse(plain.toString("utf8")) as Record<string, string>;
  const files = header.names.map((name) => {
    const content = contents[name];
    if (!FILE_NAME.test(name) || content === undefined) throw wrongFile();
    return { name, content: Buffer.from(content, "base64") };
  });
  return { createdAt: header.createdAt, from: header.from, files };
}

/** The files as a tar archive (ustar), readable by `tar -x` anywhere, each only for its owner. */
export function tarOf(files: readonly SecretFile[], now = new Date()): Buffer {
  const blocks: Buffer[] = [];
  const mtime = Math.floor(now.getTime() / 1000);
  for (const { name, content } of files) {
    const header = Buffer.alloc(512);
    const field = (value: string, offset: number, length: number) =>
      header.write(value, offset, length, "ascii");
    const octal = (value: number, length: number) =>
      `${value.toString(8).padStart(length - 1, "0")}\0`;
    field(name, 0, 100);
    field(octal(0o600, 8), 100, 8);
    field(octal(0, 8), 108, 8);
    field(octal(0, 8), 116, 8);
    field(octal(content.length, 12), 124, 12);
    field(octal(mtime, 12), 136, 12);
    field("        ", 148, 8);
    field("0", 156, 1);
    field("ustar\0", 257, 6);
    field("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
