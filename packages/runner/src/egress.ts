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
}

export interface EgressAttachment {
  /** Environment that points the run at the proxy, such as `HTTPS_PROXY`. */
  env: Record<string, string>;
}

export interface EgressGateway {
  attach(request: EgressRequest): Promise<EgressAttachment>;
  /** Must not fail if `attach` did not complete. */
  detach(runId: string, network: string): Promise<void>;
}

/** No way out. Runs that ask for egress are refused. */
export const closedEgress: EgressGateway = {
  async attach(request) {
    if (request.hosts.length > 0) {
      throw new Error("the run asks for egress, but this runner has no egress proxy configured");
    }
    return { env: {} };
  },
  async detach() {},
};

/** Variables only the runner sets; a run spec must not. */
export const RESERVED_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "HOME"];

export function isReservedEnv(name: string): boolean {
  return RESERVED_ENV.includes(name.toUpperCase());
}
