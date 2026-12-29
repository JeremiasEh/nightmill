import type { Logger, ModelProvider, PluginRegistry } from "@nightmill/sdk";
import type { CredentialStatus } from "./admin/protocol.js";
import type { Managed } from "./admin/server.js";
import {
  bindingOf,
  boundTo,
  checkManaged,
  customAddressAllowed,
  type ManagedProvider,
  ManagedProviderError,
  type ManagedProviders,
  pluginOf,
} from "./managed-providers.js";
import { isPublicAddress } from "./policy.js";
import { withCause } from "./proxy.js";
import type { SealedCredentials } from "./sealed-credentials.js";

export interface ProviderSetOptions {
  plugins: PluginRegistry;
  credentials: SealedCredentials;
  managed: ManagedProviders;
  /** `models` of the config file. */
  file: Record<string, Record<string, unknown>>;
  allowSubscription: boolean;
  /** Which providers the web interface may set up. */
  webProviders?: "all" | "known" | "none";
  logger: Logger;
}

/**
 * The model providers the proxy serves: those of the config file, which win,
 * and those set up in nightmill's web interface. `providers` is the map the
 * proxy reads for every request, so a change takes effect at once.
 */
/** A plugin's logger: everything it says names its provider. */
function providerLogger(logger: Logger, provider: string): Logger {
  const add = (fields?: Record<string, unknown>) => ({ provider, ...fields });
  return {
    debug: (message, fields) => logger.debug(message, add(fields)),
    info: (message, fields) => logger.info(message, add(fields)),
    warn: (message, fields) => logger.warn(message, add(fields)),
    error: (message, fields) => logger.error(message, add(fields)),
  };
}

/** A credential read before the provider's address is known. */
const NOT_YET = "the credential is read once the provider's address is known";

export class ProviderSet {
  readonly providers = new Map<string, ModelProvider>();
  /** Credentials of managed providers, by full name: what they are sealed under. */
  readonly #labels = new Map<string, string>();
  readonly #options: ProviderSetOptions;

  constructor(options: ProviderSetOptions) {
    this.#options = options;
  }

  async init(): Promise<void> {
    const { file, logger } = this.#options;
    for (const [name, { plugin, ...settings }] of Object.entries(file)) {
      // `plugin` lets several providers use one plugin, such as `ollama` and `vllm` with `openai`.
      const pluginName = typeof plugin === "string" ? plugin : name;
      const created = await this.#options.plugins.get("model", pluginName).create(settings, {
        logger: providerLogger(logger, name),
        secret: this.#options.credentials.secrets(name),
      });
      this.providers.set(name, { ...created, provider: name });
    }
    await this.refresh();
  }

  /**
   * Takes up what another replica of the proxy set up in the web interface or
   * removed, as `providers.json` on their shared volume says. False if nothing
   * changed.
   */
  async refresh(): Promise<boolean> {
    const { file, managed, logger } = this.#options;
    const before = managed.all();
    const changed = await managed.load((name, reason) =>
      logger.warn("a model provider set up in the web interface is left out", { name, reason }),
    );
    if (!changed) return false;
    const now = managed.all();
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(now, name) && !Object.hasOwn(file, name)) this.#forget(name);
    }
    for (const [name, provider] of Object.entries(now)) {
      if (Object.hasOwn(file, name)) {
        logger.warn(
          "the config file sets this model provider; the one of the web interface is left out",
          {
            name,
          },
        );
        continue;
      }
      const same = JSON.stringify(before[name]) === JSON.stringify(provider);
      if (same && this.providers.has(name)) continue;
      try {
        this.providers.set(name, await this.#build(name, provider));
      } catch (error) {
        this.#forget(name);
        logger.warn("a model provider set up in the web interface is left out", {
          name,
          reason: (error as Error).message,
        });
      }
    }
    return true;
  }

  #forget(name: string): void {
    const credential = this.providers.get(name)?.credentialName;
    if (credential !== undefined) this.#labels.delete(`${name}_${credential}`);
    this.providers.delete(name);
  }

  names(): string[] {
    return [...this.providers.keys()];
  }

  async status(): Promise<Record<string, CredentialStatus>> {
    const status: Record<string, CredentialStatus> = {};
    for (const [name, provider] of this.providers) {
      if (provider.credentialName === undefined) continue;
      const full = `${name}_${provider.credentialName}`;
      const seal = this.#labels.get(full);
      status[name] = {
        name: full,
        source: await this.#options.credentials.source(full),
        ...(seal ? { seal } : {}),
      };
    }
    return status;
  }

  setCredential(full: string, sealed: unknown): Promise<void> {
    return this.#options.credentials.set(full, sealed, this.#labels.get(full) ?? full);
  }

  /** For the admin API. */
  managed(): Managed {
    return {
      all: () => this.#options.managed.all(),
      allowSubscription: this.#options.allowSubscription,
      allowCustom: (this.#options.webProviders ?? "all") === "all",
      set: (name, input) => this.#set(name, input),
      remove: (name) => this.#remove(name),
    };
  }

  async #set(name: string, input: unknown): Promise<void> {
    const provider = checkManaged(name, input);
    // What another replica did first, so that it is not written over.
    await this.refresh();
    if (Object.hasOwn(this.#options.file, name)) {
      throw new ManagedProviderError(
        `the config file on the server sets ${name}; change it there`,
        "conflict",
      );
    }
    const before = this.providers.get(name);
    const full =
      before?.credentialName === undefined ? undefined : `${name}_${before.credentialName}`;
    const label = full === undefined ? undefined : this.#labels.get(full);
    const built = await this.#build(name, provider);
    // Bound to something else, the old credential is unreadable: gone, so that it shows as missing.
    if (full !== undefined && label !== this.#labels.get(full)) {
      await this.#options.credentials.remove(full);
    }
    await this.#options.managed.set(name, provider);
    this.providers.set(name, built);
  }

  async #remove(name: string): Promise<void> {
    if (Object.hasOwn(this.#options.file, name)) {
      throw new ManagedProviderError(
        `the config file on the server sets ${name}; remove it there`,
        "conflict",
      );
    }
    await this.refresh();
    const before = this.providers.get(name);
    if (before === undefined)
      throw new ManagedProviderError(`no model provider ${name}`, "invalid");
    await this.#options.managed.remove(name);
    this.providers.delete(name);
    if (before.credentialName !== undefined) {
      const full = `${name}_${before.credentialName}`;
      this.#labels.delete(full);
      await this.#options.credentials.remove(full);
    }
  }

  async #build(name: string, managed: ManagedProvider): Promise<ModelProvider> {
    const allowed = this.#options.webProviders ?? "all";
    if (allowed === "none" || (allowed === "known" && managed.kind === "custom")) {
      throw new ManagedProviderError(
        allowed === "none"
          ? "the egress proxy's config file allows no providers from the web interface (webProviders)"
          : "the egress proxy's config file allows only known providers from the web interface (webProviders)",
        "conflict",
      );
    }
    if (managed.kind === "anthropic" && managed.credential === "oauth") {
      if (!this.#options.allowSubscription) {
        throw new ManagedProviderError(
          "a Claude subscription needs `allowSubscription: true` in the egress proxy's config file, whose operator decides whether the provider's terms allow it",
          "conflict",
        );
      }
    }
    const { plugin, settings } = pluginOf(managed);
    // Known once the plugin made it: what its credentials are sealed with.
    let upstream: string | undefined;
    const sealed = this.#options.credentials.secrets(name, (full) =>
      bindingOf(full, boundTo(managed, upstream ?? "")),
    );
    const logger = providerLogger(this.#options.logger, name);
    const created = await this.#options.plugins.get("model", plugin).create(settings, {
      // A plugin's check of its credential at start: done below, once the address is known.
      logger: {
        ...logger,
        warn: (message, fields) => message !== NOT_YET && logger.warn(message, fields),
      },
      secret: (secret) =>
        upstream === undefined ? Promise.reject(new Error(NOT_YET)) : sealed(secret),
    });
    upstream = created.upstream;
    if (created.credentialName !== undefined && boundTo(managed, upstream) !== upstream) {
      // Sealed under its address by a version before: sealed again, under what it is bound to now.
      const full = `${name}_${created.credentialName}`;
      await this.#options.credentials
        .reseal(full, bindingOf(full, upstream), bindingOf(full, boundTo(managed, upstream)))
        .catch((error: unknown) => logger.warn(withCause(error)));
    }
    await created.credential().catch((error: unknown) => logger.warn(withCause(error)));
    if (created.credentialName !== undefined) {
      const full = `${name}_${created.credentialName}`;
      this.#labels.set(full, bindingOf(full, boundTo(managed, upstream)));
    }
    return {
      ...created,
      provider: name,
      ...(managed.kind === "custom"
        ? {
            allowAddress: managed.upstream.startsWith("http://")
              ? // Without TLS only within your own network: never across the internet.
                (address: string) => customAddressAllowed(address) && !isPublicAddress(address)
              : customAddressAllowed,
          }
        : {}),
    };
  }
}
