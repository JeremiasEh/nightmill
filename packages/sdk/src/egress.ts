/**
 * How a run reaches the egress proxy. Runs have no DNS; the runner adds this
 * name to the run's `/etc/hosts`, pointing at the proxy's address on the
 * run's network.
 */
export const EGRESS_HOSTNAME = "nightmill-egress";
export const EGRESS_PORT = 3128;
export const EGRESS_URL = `http://${EGRESS_HOSTNAME}:${EGRESS_PORT}`;

/**
 * Base URL of a model provider's API for a run, such as
 * `http://nightmill-egress:3128/model/anthropic`. The proxy forwards to the
 * provider and adds the credential.
 */
export function modelEndpoint(provider: string): string {
  return `${EGRESS_URL}/model/${provider}`;
}

/**
 * Address of an MCP server for a run, such as
 * `http://nightmill-egress:3128/mcp/issues`. The proxy forwards to the real
 * one, adds the credential, and checks each call.
 */
/**
 * Where a run reads a private package registry, such as
 * `http://nightmill-egress:3128/registry/npm`. The proxy adds the credential
 * and lets it only read.
 */
export function registryEndpoint(name: string): string {
  return `${EGRESS_URL}/registry/${name}`;
}

export function mcpEndpoint(server: string): string {
  return `${EGRESS_URL}/mcp/${server}`;
}

/** A provider name as used in `factory.yaml` model ids and in `RunSpec.models`. MCP servers are named alike. */
export const PROVIDER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A model, `<provider>/<model>`, or all that begin so, ending in `*`, as in `RunSpec.allowedModels`. */
export const MODEL_PATTERN = /^[a-z0-9][a-z0-9-]*\/(?:[^\s*]+\*?|\*)$/;

/** Whether `model` (`<provider>/<model>`) is in each of the lists; with none, any is. */
export function modelInLists(model: string, lists: readonly (readonly string[])[]): boolean {
  return lists.every(
    (list) =>
      list.length === 0 ||
      list.some((pattern) =>
        pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern,
      ),
  );
}
