import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import {
  type SealedSecret,
  SealedSecretError,
  type SealingKey,
  sealSecret,
} from "@nightmill/sdk/sealed";

const NAME = /^[a-z0-9]+(_[a-z0-9]+)+$/;

/** Where a credential comes from. A file wins. */
export type CredentialSource = "file" | "sealed" | "missing";

export class CredentialError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "conflict",
  ) {
    super(message);
  }
}

/**
 * Credentials sealed for this egress proxy (`@nightmill/sdk/sealed`), entered in
 * nightmill's web interface. They are kept sealed on the proxy's own volume and
 * opened for each request; the server that passed them on cannot read them.
 * Files in the secrets directory win, as they always did.
 */
export class SealedCredentials {
  readonly #files: string;
  readonly #directory: string;
  readonly #key: SealingKey | undefined;

  constructor(options: {
    /** The secrets directory, with credentials as files. */
    files: string;
    /** Where sealed credentials are kept. */
    directory: string;
    /** Without one, nothing can be sealed for this proxy. */
    key: SealingKey | undefined;
  }) {
    this.#files = options.files;
    this.#directory = join(options.directory, "sealed");
    this.#key = options.key;
  }

  /** What browsers seal for, if there is a key. */
  get publicKey(): string | undefined {
    return this.#key?.publicKey;
  }

  async source(name: string): Promise<CredentialSource> {
    checkName(name);
    if (await nonEmpty(join(this.#files, name))) return "file";
    if (this.#key !== undefined && (await nonEmpty(join(this.#directory, name)))) return "sealed";
    return "missing";
  }

  /**
   * Keeps `sealed` as the credential `name`, once it has opened it. `label` is
   * what it was sealed under, if not its name: for a provider set up in the
   * web interface, the name and the address (`bindingOf`).
   */
  async set(name: string, sealed: unknown, label = name): Promise<void> {
    checkName(name);
    if (this.#key === undefined) {
      throw new CredentialError("the egress proxy has no sealing_key: run ./setup.sh", "conflict");
    }
    if (await nonEmpty(join(this.#files, name))) {
      throw new CredentialError(`the file ${name} exists and wins: remove it first`, "conflict");
    }
    let value: string;
    try {
      value = (await this.#key.open(label, sealed)).trim();
    } catch (error) {
      if (error instanceof SealedSecretError) throw new CredentialError(error.message, "invalid");
      throw error;
    }
    if (value === "") throw new CredentialError(`${name} is empty`, "invalid");
    await this.#write(name, sealed as SealedSecret);
  }

  /**
   * Seals the sealed credential `name` again, under `label` instead of `was`,
   * if it opens under `was`. Nothing changes if it opens under `label`
   * already, or under neither, or if it is a file.
   */
  async reseal(name: string, was: string, label: string): Promise<void> {
    checkName(name);
    if (this.#key === undefined || (await nonEmpty(join(this.#files, name)))) return;
    const text = await readText(join(this.#directory, name));
    if (text === undefined) return;
    const sealed: unknown = JSON.parse(text);
    if (
      await this.#key.open(label, sealed).then(
        () => true,
        () => false,
      )
    )
      return;
    const value = await this.#key.open(was, sealed).catch(() => undefined);
    if (value === undefined) return;
    await this.#write(name, await sealSecret(this.#key.publicKey, label, value));
  }

  async #write(name: string, blob: SealedSecret): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    // Written whole, then renamed: a request never reads half of it.
    const file = join(this.#directory, name);
    const temporary = `${file}.${randomBytes(6).toString("hex")}`;
    await writeFile(
      temporary,
      JSON.stringify({ v: blob.v, key: blob.key, nonce: blob.nonce, data: blob.data }),
      { mode: 0o600 },
    );
    await rename(temporary, file);
  }

  /** Forgets the sealed credential `name`; a file of the name stays. */
  async remove(name: string): Promise<void> {
    checkName(name);
    await rm(join(this.#directory, name), { force: true });
  }

  /**
   * Reads `<prefix>_<name>`: the file, else the sealed one. Like `fileSecrets`,
   * for each request, so that a new credential takes effect at once.
   */
  secrets(prefix: string, labelOf: (full: string) => string = (full) => full) {
    return async (name: string): Promise<Secret> => {
      const full = `${prefix}_${name}`;
      checkName(full);
      const file = await readText(join(this.#files, full));
      if (file) return new Secret(file);
      const sealed = this.#key ? await readText(join(this.#directory, full)) : undefined;
      if (sealed && this.#key) {
        return new Secret((await this.#key.open(labelOf(full), JSON.parse(sealed))).trim());
      }
      throw new Error(
        `the credential ${full} is missing: enter it on nightmill's Setup page, or put it into ${join(this.#files, full)}`,
      );
    };
  }
}

function checkName(name: string): void {
  if (!NAME.test(name)) throw new CredentialError(`invalid credential name ${name}`, "invalid");
}

async function readText(file: string): Promise<string | undefined> {
  try {
    const text = (await readFile(file, "utf8")).trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

async function nonEmpty(file: string): Promise<boolean> {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}
