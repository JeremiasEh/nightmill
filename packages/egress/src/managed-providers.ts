import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { PROVIDER_NAME } from "@nightmill/sdk";
import { z } from "zod";

/**
 * Model providers set up in nightmill's web interface, next to those of the
 * config file. Known kinds get their address from here, never from the
 * request; only `custom` names one. Every credential of such a provider is
 * sealed together with its address (see `bindingOf`), so a provider whose
 * address is changed afterwards has no credential: a server that is taken over
 * cannot redirect a key it never could read. Vertex AI's are bound to the
 * project instead (`boundTo`): its addresses are all Google's.
 */
export const ManagedProviderSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("anthropic"),
    /** `oauth`: a Claude subscription; needs `allowSubscription` in the config file. */
    credential: z.enum(["api-key", "oauth"]).default("api-key"),
  }),
  z.strictObject({ kind: z.literal("openai") }),
  z.strictObject({
    kind: z.literal("bedrock"),
    region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/, "an AWS region, such as eu-central-1"),
  }),
  z.strictObject({
    kind: z.literal("vertex"),
    project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "a Google Cloud project id"),
    /** `global` serves the most models; a region keeps the data there. */
    region: z
      .string()
      .regex(/^(?:global|[a-z]+-[a-z]+\d+)$/, "global, or a region such as europe-west1")
      .default("global"),
  }),
  z.strictObject({
    kind: z.literal("custom"),
    /** An API in OpenAI's form, such as Ollama, vLLM or LiteLLM: its base URL. */
    upstream: z.url({ protocol: /^https?$/ }).refine((text) => {
      const { username, password, hash, search } = new URL(text);
      return username === "" && password === "" && hash === "" && search === "";
    }, "must not contain a login, query or fragment"),
    credential: z.enum(["api-key", "none"]).default("api-key"),
  }),
]);
export type ManagedProvider = z.infer<typeof ManagedProviderSchema>;

/** Names a custom provider may not take: they would read as the known kinds. */
const KNOWN = ["anthropic", "openai", "bedrock", "vertex"];

export class ManagedProviderError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "conflict",
  ) {
    super(message);
  }
}

/** Checks a provider before it is kept; throws `ManagedProviderError`. */
export function checkManaged(name: string, input: unknown): ManagedProvider {
  if (!PROVIDER_NAME.test(name)) {
    throw new ManagedProviderError(`${name}: use lowercase letters, digits and dashes`, "invalid");
  }
  const parsed = ManagedProviderSchema.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "kind"}: ${i.message}`);
    throw new ManagedProviderError(problems.join("; "), "invalid");
  }
  if (parsed.data.kind === "custom") {
    if (KNOWN.includes(name)) {
      throw new ManagedProviderError(
        `${name} is a known provider: name yours otherwise`,
        "invalid",
      );
    }
    if (!webAddressAllowed(parsed.data.upstream)) {
      throw new ManagedProviderError(
        "upstream: not the proxy's own host, nor a link-local or metadata address",
        "invalid",
      );
    }
  }
  return parsed.data;
}

/** The plugin that serves it, and that plugin's settings. */
export function pluginOf(provider: ManagedProvider): {
  plugin: string;
  settings: Record<string, unknown>;
} {
  switch (provider.kind) {
    case "anthropic":
      return { plugin: "anthropic", settings: { credential: provider.credential } };
    case "openai":
      return { plugin: "openai", settings: { upstream: "https://api.openai.com/v1" } };
    case "bedrock":
      return { plugin: "bedrock", settings: { region: provider.region } };
    case "vertex":
      return { plugin: "vertex", settings: { project: provider.project, region: provider.region } };
    case "custom":
      return {
        plugin: "openai",
        settings: {
          upstream: provider.upstream,
          credential: provider.credential,
          // Only an address in the operator's own network has no TLS; nothing else differs.
          allowHttp: provider.upstream.startsWith("http://"),
        },
      };
  }
}

/**
 * What a credential of a managed provider is sealed under: its name and the
 * address it goes to. The browser seals for the same, so a changed address
 * makes the credential unreadable.
 */
export function bindingOf(credential: string, upstream: string): string {
  return `${credential} for ${upstream}`;
}

/**
 * What a provider's credentials are bound to: its address, or for Vertex AI
 * its project, whose every address is Google's own. So a Vertex AI provider
 * keeps its key in another region, and loses it for another project.
 */
export function boundTo(provider: ManagedProvider, upstream: string): string {
  return provider.kind === "vertex" ? `Vertex AI project ${provider.project}` : upstream;
}

/**
 * Where a custom provider set up in the web interface may point: anywhere but
 * the proxy's own host and link-local addresses, where cloud metadata services
 * hand out the machine's credentials. Private networks stay allowed: a model
 * of your own, such as Ollama, is usually there.
 */
const forbidden = new BlockList();
forbidden.addSubnet("0.0.0.0", 8, "ipv4");
forbidden.addSubnet("127.0.0.0", 8, "ipv4");
forbidden.addSubnet("169.254.0.0", 16, "ipv4");
forbidden.addSubnet("::", 128, "ipv6");
forbidden.addSubnet("::1", 128, "ipv6");
forbidden.addSubnet("fe80::", 10, "ipv6");
// AWS's metadata service over IPv6.
forbidden.addSubnet("fd00:ec2::", 32, "ipv6");

export function customAddressAllowed(address: string): boolean {
  const plain = address.replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(plain);
  if (mapped) return customAddressAllowed(mapped[1] as string);
  const family = isIP(plain);
  if (family === 4) return !forbidden.check(plain, "ipv4");
  if (family === 6) return !/^::ffff:/i.test(plain) && !forbidden.check(plain, "ipv6");
  return false;
}

/**
 * Whether an address an admin chose in the web interface may be used: not a
 * metadata service's name, and not an address `customAddressAllowed` refuses.
 * Names are checked again when they are looked up.
 */
export function webAddressAllowed(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return !METADATA_NAMES.test(host) && (isIP(host) === 0 || customAddressAllowed(host));
}

/** Names of metadata services, refused before any lookup. */
const METADATA_NAMES =
  /^(?:metadata|metadata\.google\.internal|instance-data(?:\.ec2\.internal)?)\.?$/i;

/** Kept in the proxy's state directory, as `providers.json`. */
export class ManagedProviders {
  readonly #file: string;
  #providers: Record<string, ManagedProvider> = {};
  /** The file as last read or written, to see whether another replica changed it. */
  #text: string | undefined;

  constructor(stateDirectory: string) {
    this.#file = join(stateDirectory, "providers.json");
  }

  /**
   * Reads what was kept; a provider that no longer parses is left out, and said.
   * False if the file is as it was when last read or written.
   */
  async load(onDropped: (name: string, reason: string) => void): Promise<boolean> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch {
      return false;
    }
    if (text === this.#text) return false;
    const kept = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
    const providers: Record<string, ManagedProvider> = {};
    for (const [name, value] of Object.entries(kept)) {
      try {
        providers[name] = checkManaged(name, value);
      } catch (error) {
        onDropped(name, (error as Error).message);
      }
    }
    this.#providers = providers;
    this.#text = text;
    return true;
  }

  all(): Readonly<Record<string, ManagedProvider>> {
    return this.#providers;
  }

  async set(name: string, provider: ManagedProvider): Promise<void> {
    await this.#save({ ...this.#providers, [name]: provider });
  }

  async remove(name: string): Promise<void> {
    const { [name]: _, ...rest } = this.#providers;
    await this.#save(rest);
  }

  async #save(providers: Record<string, ManagedProvider>): Promise<void> {
    await mkdir(join(this.#file, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${randomBytes(6).toString("hex")}`;
    const text = `${JSON.stringify(providers, null, 2)}\n`;
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, this.#file);
    this.#providers = providers;
    this.#text = text;
  }
}
