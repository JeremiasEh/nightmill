/**
 * Package registries: those of the config file, and those set up in
 * nightmill's web interface. A web one is kept in the state directory as
 * `registries.json`, and its credential sealed for the proxy together with its
 * address (`packageRegistrySeal`): a registry whose address is changed
 * afterwards has no credential, so a server that is taken over cannot send a
 * login it never could read somewhere else. Its address may be in the
 * company's network, but never the proxy's own host, link-local addresses or
 * metadata services, also after a name is looked up.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileSecrets, type Logger, PROVIDER_NAME, Secret } from "@nightmill/sdk";
import { packageRegistryCredential, packageRegistrySeal } from "@nightmill/sdk/sealed";
import { z } from "zod";
import { customAddressAllowed, webAddressAllowed } from "./managed-providers.js";
import type { PackageRegistry } from "./package-registry.js";
import { isPublicAddress } from "./policy.js";
import type { SealedCredentials } from "./sealed-credentials.js";

const Credential = z.union([
  z.enum(["none", "bearer", "basic"]),
  z.strictObject({ header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]*$/) }),
]);
export type RegistryCredential = z.infer<typeof Credential>;

const Url = z.url({ protocol: /^https?$/ }).refine((text) => {
  const { username, password, hash, search } = new URL(text);
  return username === "" && password === "" && hash === "" && search === "";
}, "must not contain a login, query or fragment");

/** A registry as the web interface sets it up. */
export const WebRegistrySchema = z.strictObject({
  url: Url,
  credential: Credential.default("bearer"),
});
export type WebRegistry = z.infer<typeof WebRegistrySchema>;

/** What the admin API takes: the registry, and its credential sealed for the proxy. */
export const WebRegistryInputSchema = WebRegistrySchema.extend({ sealed: z.unknown().optional() });

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "conflict" | "missing",
  ) {
    super(message);
  }
}

/** The headers a credential of this kind sends. */
async function headersOf(
  credential: RegistryCredential,
  token: () => Promise<Secret>,
): Promise<Record<string, Secret>> {
  if (credential === "none") return {};
  if (credential === "bearer")
    return { authorization: new Secret(`Bearer ${(await token()).reveal()}`) };
  if (credential === "basic") {
    const encoded = Buffer.from((await token()).reveal().trim()).toString("base64");
    return { authorization: new Secret(`Basic ${encoded}`) };
  }
  return { [credential.header.toLowerCase()]: await token() };
}

export class PackageRegistries {
  /** What the proxy reads, for each request: the config file's and the web's. */
  readonly live = new Map<string, PackageRegistry>();
  readonly #file: Record<string, { url: string; credential: RegistryCredential }>;
  readonly #secretsDirectory: string;
  readonly #sealed: SealedCredentials;
  readonly #path: string;
  readonly #logger: Logger;
  /** Whether the web interface may set them up. */
  readonly web: boolean;
  #web: Record<string, WebRegistry> = {};
  #text: string | undefined;

  constructor(options: {
    file: Record<string, { url: string; credential: RegistryCredential }>;
    secretsDirectory: string;
    sealed: SealedCredentials;
    stateDirectory: string;
    web: boolean;
    logger: Logger;
  }) {
    this.#file = options.file;
    this.#secretsDirectory = options.secretsDirectory;
    this.#sealed = options.sealed;
    this.#path = join(options.stateDirectory, "registries.json");
    this.web = options.web;
    this.#logger = options.logger;
  }

  /** The config file's, whose credentials must be there, then those of the web. */
  async init(): Promise<void> {
    for (const [name, { url, credential }] of Object.entries(this.#file)) {
      // Read for each request, so a rotated secret takes effect without a restart.
      const token = () => fileSecrets(this.#secretsDirectory, `registry_${name}`)("token");
      const headers = () => headersOf(credential, token);
      await headers();
      this.live.set(name, { url, headers });
    }
    await this.refresh();
  }

  /** Takes up what another replica set up; cheap when nothing changed. */
  async refresh(): Promise<void> {
    if (!this.web) return;
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch {
      return;
    }
    if (text === this.#text) return;
    const kept = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
    const web: Record<string, WebRegistry> = {};
    for (const [name, value] of Object.entries(kept)) {
      const parsed = WebRegistrySchema.safeParse(value);
      if (parsed.success && PROVIDER_NAME.test(name) && !Object.hasOwn(this.#file, name)) {
        web[name] = parsed.data;
      } else {
        this.#logger.warn("a package registry of the web interface is left out", { name });
      }
    }
    this.#apply(web, text);
  }

  names(): string[] {
    return [...this.live.keys()];
  }

  /** Those set up in the web interface, without credentials. */
  webRegistries(): Record<string, WebRegistry> {
    return { ...this.#web };
  }

  /** Sets one up, or changes it; its credential is opened once, to check it. */
  async set(name: string, input: unknown): Promise<void> {
    if (!this.web) {
      throw new RegistryError("package registries are set in the proxy's config file", "conflict");
    }
    if (!PROVIDER_NAME.test(name)) {
      throw new RegistryError(`${name}: use lowercase letters, digits and dashes`, "invalid");
    }
    if (Object.hasOwn(this.#file, name)) {
      throw new RegistryError(`${name} is set in the proxy's config file`, "conflict");
    }
    const parsed = WebRegistryInputSchema.safeParse(input);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "it"}: ${i.message}`);
      throw new RegistryError(problems.join("; "), "invalid");
    }
    const { sealed, ...registry } = parsed.data;
    if (!webAddressAllowed(registry.url)) {
      throw new RegistryError(
        "url: not the proxy's own host, nor a link-local or metadata address",
        "invalid",
      );
    }
    const credential = packageRegistryCredential(name);
    if (registry.credential === "none") {
      await this.#sealed.remove(credential);
    } else {
      if (sealed === undefined) {
        throw new RegistryError("the credential is missing: send it sealed", "invalid");
      }
      try {
        await this.#sealed.set(credential, sealed, packageRegistrySeal(name, registry.url));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        throw new RegistryError(
          (error as Error).message,
          code === "conflict" ? "conflict" : "invalid",
        );
      }
    }
    await this.#save({ ...this.#web, [name]: registry });
  }

  async remove(name: string): Promise<void> {
    if (Object.hasOwn(this.#file, name)) {
      throw new RegistryError(`${name} is set in the proxy's config file`, "conflict");
    }
    if (!Object.hasOwn(this.#web, name)) {
      throw new RegistryError(`no package registry ${name}`, "missing");
    }
    const { [name]: _, ...rest } = this.#web;
    await this.#save(rest);
    await this.#sealed.remove(packageRegistryCredential(name));
  }

  async #save(web: Record<string, WebRegistry>): Promise<void> {
    await mkdir(join(this.#path, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.${randomBytes(6).toString("hex")}`;
    const text = `${JSON.stringify(web, null, 2)}\n`;
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, this.#path);
    this.#apply(web, text);
  }

  #apply(web: Record<string, WebRegistry>, text: string): void {
    for (const name of Object.keys(this.#web)) {
      if (!Object.hasOwn(web, name)) this.live.delete(name);
    }
    for (const [name, { url, credential }] of Object.entries(web)) {
      const full = packageRegistryCredential(name);
      const label = packageRegistrySeal(name, url);
      // `registry` and the rest, as `secrets` puts the name together.
      const read = this.#sealed.secrets("registry", () => label);
      const token = () => read(full.slice("registry_".length));
      this.live.set(name, {
        url,
        headers: () => headersOf(credential, token),
        // Without TLS only within your own network: never across the internet.
        allowAddress: url.startsWith("http://")
          ? (address) => customAddressAllowed(address) && !isPublicAddress(address)
          : customAddressAllowed,
      });
    }
    this.#web = web;
    this.#text = text;
  }
}
