import {
  EGRESS_HOSTNAME,
  EGRESS_URL,
  type ModelAccess,
  type ModelUsage,
  type RunAbout,
} from "@nightmill/sdk";

/**
 * How a run reaches the outside: not at all, or through the egress proxy.
 * Each run has its own internal Docker network; a gateway connects the proxy
 * to it and tells the proxy which hosts this run may reach.
 */

export interface EgressRequest {
  runId: string;
  /** Docker network of the run. */
  network: string;
  /** Allowed hostnames, already checked by `checkRunSpec`. */
  hosts: readonly string[];
  /** Allowed model providers. */
  models: readonly string[];
  /** MCP servers the run may use. */
  mcp: readonly string[];
  /** Private package registries it may read. */
  registries?: readonly string[] | undefined;
  /** The models it may call, already checked by `checkRunSpec`; none: any of `models`. */
  allowedModels?: readonly (readonly string[])[] | undefined;
  about: RunAbout;
}

export interface EgressAttachment {
  /** Environment that points the run at the proxy, such as `HTTPS_PROXY`. */
  env: Record<string, string>;
  /** Entries for the run's `/etc/hosts`, by name: runs have no DNS. */
  hosts: Record<string, string>;
}

export interface EgressGateway {
  /** The proxy's model credentials, if it has them. */
  readonly modelAccess?: ModelAccess | undefined;
  attach(request: EgressRequest): Promise<EgressAttachment>;
  /** Closes the run's way out and says what models it used. */
  close(runId: string): Promise<ModelUsage[]>;
  /** Must not fail if `attach` did not complete. */
  detach(runId: string, network: string): Promise<void>;
}

/** Whether a run needs the proxy at all. */
export function wantsEgress(request: {
  hosts?: readonly string[];
  egress?: readonly string[];
  models: readonly string[];
  mcp: readonly string[];
  registries?: readonly string[] | undefined;
}): boolean {
  const hosts = request.hosts ?? request.egress ?? [];
  return (
    hosts.length + request.models.length + request.mcp.length + (request.registries ?? []).length >
    0
  );
}

/** No way out. Runs that ask for egress or models are refused. */
export const closedEgress: EgressGateway = {
  async attach(request) {
    if (wantsEgress(request)) {
      throw new Error("the run asks for egress, but this runner has no egress proxy configured");
    }
    return { env: {}, hosts: {} };
  },
  close: async () => [],
  async detach() {},
};

/** Variables only the runner sets; a run spec must not. */
export const RESERVED_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "HOME"];

/** What a run behind the proxy gets: the proxy for HTTPS, direct access to the proxy itself. */
export function proxyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY"]) {
    env[name] = EGRESS_URL;
    env[name.toLowerCase()] = EGRESS_URL;
  }
  env.NO_PROXY = EGRESS_HOSTNAME;
  env.no_proxy = EGRESS_HOSTNAME;
  return env;
}

export function isReservedEnv(name: string): boolean {
  return RESERVED_ENV.includes(name.toUpperCase());
}
