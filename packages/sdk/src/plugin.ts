/**
 * Plugins are npm packages that export a definition: a manifest and a
 * `create` function. The manifest names the contract version (`sdkVersion`)
 * the plugin was built against; nightmill refuses plugins for another version.
 */
import type { AgentRuntime } from "./agent.js";
import type { ModelProvider } from "./model.js";
import type { Runner } from "./runner.js";
import type { ScmHost } from "./scm.js";
import type { Secret } from "./secret.js";
import type { Tracker } from "./tracker.js";

/** Version of the plugin contracts. Raised on every breaking change. */
export const SDK_VERSION = 1;

export const PLUGIN_KINDS = ["agent-runtime", "tracker", "scm", "runner", "model"] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** What `create` returns for each kind. */
export interface PluginInstances {
  "agent-runtime": AgentRuntime;
  tracker: Tracker;
  scm: ScmHost;
  runner: Runner;
  model: ModelProvider;
}

export interface PluginManifest<K extends PluginKind = PluginKind> {
  kind: K;
  /** Referenced from configuration, such as `agent: claude-code`. Lowercase letters, digits and dashes. */
  name: string;
  sdkVersion: number;
  description?: string;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface PluginContext {
  logger: Logger;
  /**
   * A secret configured for this plugin, such as a GitHub App private key.
   * Rejects if the secret is not configured.
   */
  secret(name: string): Promise<Secret>;
}

export interface PluginDefinition<K extends PluginKind = PluginKind> {
  manifest: PluginManifest<K>;
  /** `settings` come from configuration (`with` in `factory.yaml`) and are untrusted: validate them. */
  create(
    settings: Readonly<Record<string, unknown>>,
    context: PluginContext,
  ): Promise<PluginInstances[K]>;
}

const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Problems with a manifest; empty when it is valid. */
export function checkManifest(manifest: PluginManifest): string[] {
  const problems: string[] = [];
  if (!(PLUGIN_KINDS as readonly string[]).includes(manifest.kind)) {
    problems.push(`unknown plugin kind \`${manifest.kind}\``);
  }
  if (!PLUGIN_NAME.test(manifest.name)) {
    problems.push(
      `invalid plugin name \`${manifest.name}\`: use lowercase letters, digits and dashes`,
    );
  }
  if (manifest.sdkVersion !== SDK_VERSION) {
    problems.push(
      `plugin \`${manifest.name}\` was built for SDK version ${manifest.sdkVersion}, this is version ${SDK_VERSION}`,
    );
  }
  return problems;
}

/** Declares a plugin. Checks the manifest so mistakes show up when the module loads. */
export function definePlugin<K extends PluginKind>(
  definition: PluginDefinition<K>,
): PluginDefinition<K> {
  const problems = checkManifest(definition.manifest);
  if (problems.length > 0) {
    throw new Error(problems.join("; "));
  }
  return definition;
}

/** The plugins available to one nightmill instance, by kind and name. */
export class PluginRegistry {
  readonly #plugins = new Map<string, PluginDefinition>();

  register(definition: PluginDefinition): void {
    const problems = checkManifest(definition.manifest);
    if (problems.length > 0) {
      throw new Error(problems.join("; "));
    }
    const { kind, name } = definition.manifest;
    const key = `${kind}:${name}`;
    if (this.#plugins.has(key)) {
      throw new Error(`a ${kind} plugin named \`${name}\` is already registered`);
    }
    this.#plugins.set(key, definition);
  }

  get<K extends PluginKind>(kind: K, name: string): PluginDefinition<K> {
    const definition = this.#plugins.get(`${kind}:${name}`);
    if (definition === undefined) {
      const known = this.names(kind);
      const hint = known.length > 0 ? `; available: ${known.join(", ")}` : "";
      throw new Error(`no ${kind} plugin named \`${name}\`${hint}`);
    }
    return definition as PluginDefinition<K>;
  }

  names(kind: PluginKind): string[] {
    return [...this.#plugins.values()]
      .filter((definition) => definition.manifest.kind === kind)
      .map((definition) => definition.manifest.name)
      .sort();
  }
}
