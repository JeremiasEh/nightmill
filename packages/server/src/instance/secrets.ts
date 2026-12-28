import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import type pg from "pg";
import type { InstanceConfig } from "./config.js";
import { type KeyServiceContext, keyService, VaultClient, WRAPPED_KEY_FILE } from "./kms.js";

/** `<plugin>_<name>`, as the file in the secrets directory would be named. */
const NAME = /^[a-z0-9]+(_[a-z0-9]+)+$/;
/** What the server needs before it reaches the database, or what protects the others. */
const INTERNAL = new Set(["postgres_password", "runner_token", "secrets_key"]);
/** The file with the key, in the secrets directory. */
export const SECRETS_KEY_FILE = "secrets_key";

export class SecretStoreError extends Error {
  constructor(
    message: string,
    readonly code: "unavailable" | "invalid",
  ) {
    super(message);
  }
}

export interface StoredSecret {
  name: string;
  updatedAt: Date;
  updatedBy: string;
}

/** Throws unless `name` may be stored. */
export function checkSecretName(name: string): void {
  if (!NAME.test(name)) {
    throw new SecretStoreError(`use \`<plugin>_<name>\` in lowercase, not ${name}`, "invalid");
  }
  if (INTERNAL.has(name)) {
    throw new SecretStoreError(`${name} is only a file in the secrets directory`, "invalid");
  }
}

/** The key from its file: 64 hexadecimal digits, as `setup.sh` makes it. Undefined without one. */
export async function readSecretsKey(directory: string): Promise<Buffer | undefined> {
  let text: string;
  try {
    text = (await readFile(join(directory, SECRETS_KEY_FILE), "utf8")).trim();
  } catch {
    return undefined;
  }
  if (!/^[0-9a-f]{64}$/.test(text)) {
    throw new Error(`${SECRETS_KEY_FILE} must be 64 hexadecimal digits; run ./setup.sh`);
  }
  return Buffer.from(text, "hex");
}

/** Binds a ciphertext to its name, so that one cannot be moved to another. */
const aad = (name: string) => Buffer.from(`nightmill secret ${name}`);

/**
 * Secrets set in nightmill, encrypted with a key that is not in the database.
 * Values are only read by the server for its plugins, never shown.
 */
export class SecretStore {
  readonly #pool: pg.Pool;
  readonly #key: Buffer | undefined;
  readonly #vault: VaultClient | undefined;
  /** What Vault gave, for a minute: plugins ask for their secrets often. */
  readonly #fromVault = new Map<string, { value: string | undefined; until: number }>();

  constructor(options: {
    pool: pg.Pool;
    key: Buffer | undefined;
    vault?: VaultClient | undefined;
  }) {
    this.#pool = options.pool;
    this.#key = options.key;
    this.#vault = options.vault;
  }

  /** A plugin secret from Vault (`vault.secrets`), if it has one. */
  async fromVault(name: string): Promise<Secret | undefined> {
    if (this.#vault === undefined) return undefined;
    const cached = this.#fromVault.get(name);
    let value = cached !== undefined && cached.until > Date.now() ? cached.value : undefined;
    if (cached === undefined || cached.until <= Date.now()) {
      value = await this.#vault.secret(name);
      this.#fromVault.set(name, { value, until: Date.now() + 60_000 });
    }
    return value === undefined || value.trim() === "" ? undefined : new Secret(value.trim());
  }

  /** Without a key, secrets cannot be stored, only read from files. */
  get available(): boolean {
    return this.#key !== undefined;
  }

  /**
   * 32 bytes for `purpose`, derived from the key, such as the seed of a signing
   * key; undefined without the key. A new key gives new bytes.
   */
  derive(purpose: string): Buffer | undefined {
    if (this.#key === undefined) return undefined;
    return Buffer.from(hkdfSync("sha256", this.#key, Buffer.alloc(0), `nightmill ${purpose}`, 32));
  }

  #requireKey(): Buffer {
    if (this.#key === undefined) {
      throw new SecretStoreError(
        `secrets cannot be stored without the file ${SECRETS_KEY_FILE}: run ./setup.sh`,
        "unavailable",
      );
    }
    return this.#key;
  }

  async set(name: string, value: string, author: { id?: string; name: string }): Promise<void> {
    checkSecretName(name);
    const trimmed = value.trim();
    if (trimmed === "") throw new SecretStoreError(`${name} is empty`, "invalid");
    const key = this.#requireKey();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad(name));
    const ciphertext = Buffer.concat([
      cipher.update(trimmed, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    // With an entry in the audit log, in the same statement; never the value.
    await this.#pool.query(
      `with stored as (
         insert into secrets (name, nonce, ciphertext, updated_by_id, updated_by_name)
         values ($1, $2, $3, $4, $5)
         on conflict (name) do update set nonce = $2, ciphertext = $3, updated_by_id = $4,
           updated_by_name = $5, updated_at = now()
         returning name
       )
       insert into audit_events (actor_id, actor_name, action, subject)
       select $4, $5, 'secret.set', name from stored`,
      [
        name,
        nonce.toString("base64"),
        ciphertext.toString("base64"),
        author.id ?? null,
        author.name,
      ],
    );
  }

  /** The value, or undefined if it is not stored. */
  async get(name: string): Promise<Secret | undefined> {
    const { rows } = await this.#pool.query<{ nonce: string; ciphertext: string }>(
      "select nonce, ciphertext from secrets where name = $1",
      [name],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const key = this.#requireKey();
    const sealed = Buffer.from(row.ciphertext, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.nonce, "base64"));
    decipher.setAAD(aad(name));
    decipher.setAuthTag(sealed.subarray(-16));
    try {
      return new Secret(
        Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString(
          "utf8",
        ),
      );
    } catch {
      throw new Error(`secret ${name} cannot be decrypted: was ${SECRETS_KEY_FILE} replaced?`);
    }
  }

  async list(): Promise<StoredSecret[]> {
    const { rows } = await this.#pool.query<StoredSecret>(
      `select name, updated_at as "updatedAt", updated_by_name as "updatedBy"
       from secrets order by name`,
    );
    return rows;
  }

  /** False if it was not stored. */
  async remove(
    name: string,
    author: { id?: string | undefined; name: string } = { name: "the command line" },
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `with removed as (delete from secrets where name = $1 returning name)
       insert into audit_events (actor_id, actor_name, action, subject)
       select $2, $3, 'secret.removed', name from removed`,
      [name, author.id ?? null, author.name],
    );
    return (rowCount ?? 0) > 0;
  }
}

/**
 * Secrets for a plugin: the file `<directory>/<prefix>_<name>` if there is
 * one, else the secret in Vault, else the stored one.
 */
export function pluginSecrets(directory: string, prefix: string, store: SecretStore | undefined) {
  return async (name: string): Promise<Secret> => {
    if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`invalid secret name ${name}`);
    const full = `${prefix}_${name}`;
    const file = join(directory, full);
    let text: string | undefined;
    try {
      text = (await readFile(file, "utf8")).trim();
    } catch {
      // Not a file: perhaps stored.
    }
    if (text !== undefined) {
      if (text === "") throw new Error(`secret ${full} is empty`);
      return new Secret(text);
    }
    const fromVault = await store?.fromVault(full);
    if (fromVault !== undefined) return fromVault;
    const stored = await store?.get(full);
    if (stored !== undefined) return stored;
    throw new Error(`secret ${full} is not configured (expected ${file}, or set it in nightmill)`);
  };
}

/**
 * The key of the stored secrets, as `nightmill.yaml` says: the file
 * `secrets_key`, or `secrets_key.wrapped` opened by the key service. A plain
 * file beside the wrapped one must be the same key; `warn` asks to delete it.
 */
export async function loadSecretsKey(
  config: Pick<InstanceConfig, "secretsDirectory" | "secretsKey" | "vault">,
  options: { warn?: (message: string) => void; context?: Partial<KeyServiceContext> } = {},
): Promise<Buffer | undefined> {
  const plain = await readSecretsKey(config.secretsDirectory);
  if (config.secretsKey === undefined) return plain;
  const file = join(config.secretsDirectory, WRAPPED_KEY_FILE);
  let wrapped: string;
  try {
    wrapped = (await readFile(file, "utf8")).trim();
  } catch {
    throw new Error(
      `secretsKey.kms is set, but ${file} is missing: make it with \`nightmill secrets-key wrap\``,
    );
  }
  const service = keyService(config.secretsKey, {
    secretsDirectory: config.secretsDirectory,
    ...(config.vault && { vault: new VaultClient(config.vault, config.secretsDirectory) }),
    ...options.context,
  });
  const key = await service.unwrap(wrapped);
  if (key.length !== 32)
    throw new Error(`${service.name} opened ${WRAPPED_KEY_FILE}, but it is no key of nightmill's`);
  if (plain !== undefined) {
    if (!plain.equals(key)) {
      throw new Error(
        `${SECRETS_KEY_FILE} and ${WRAPPED_KEY_FILE} are different keys: keep the right one`,
      );
    }
    options.warn?.(`${SECRETS_KEY_FILE} is still there beside ${WRAPPED_KEY_FILE}: delete it`);
  }
  return key;
}
