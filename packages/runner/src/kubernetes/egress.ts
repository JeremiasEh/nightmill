import { lookup } from "node:dns/promises";
import { EgressAdminClient } from "@nightmill/egress/client";
import {
  EGRESS_HOSTNAME,
  type Logger,
  type ModelAccess,
  type ModelUsage,
  type Secret,
} from "@nightmill/sdk";
import { type EgressAttachment, type EgressRequest, proxyEnv } from "../egress.js";
import { adminModelAccess } from "../egress-proxy.js";

/**
 * A run pod's way out in Kubernetes. All pods share one network, so the proxy
 * tells runs apart by their pod's address (`identifyBy: source`): the pod is
 * registered once it has its address, before the agent starts, and
 * unregistered before it is deleted.
 */
export interface PodEgress {
  readonly modelAccess?: ModelAccess | undefined;
  /** What a run that needs a way out gets in its pod. */
  attachment(): Promise<EgressAttachment>;
  register(request: Omit<EgressRequest, "network">, address: string): Promise<void>;
  /** Closes the run's way out and says what models it used; fine if it has none. */
  close(runId: string): Promise<ModelUsage[]>;
}

export const closedPodEgress: PodEgress = {
  async attachment() {
    throw new Error("the run asks for egress, but this runner has no egress proxy configured");
  },
  async register() {
    throw new Error("the run asks for egress, but this runner has no egress proxy configured");
  },
  close: async () => [],
};

export interface ProxyPodEgressSettings {
  /** The proxy's admin API, reachable from the runner only. */
  admin: { host: string; port: number };
  /** The proxy's name or address for runs, such as its Service. */
  proxyHost: string;
  token: Secret;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export class ProxyPodEgress implements PodEgress {
  readonly #admin: EgressAdminClient;
  readonly #proxyHost: string;
  readonly #logger: Logger;
  readonly modelAccess: ModelAccess;

  constructor(settings: ProxyPodEgressSettings, logger: Logger = silent) {
    this.#admin = new EgressAdminClient(settings.admin, settings.token);
    this.#proxyHost = settings.proxyHost;
    this.#logger = logger;
    this.modelAccess = adminModelAccess(this.#admin);
  }

  /** The model providers the proxy has credentials for. Fails if it is unreachable. */
  async verify(): Promise<string[]> {
    await this.attachment();
    return (await this.#admin.health()).providers;
  }

  async attachment(): Promise<EgressAttachment> {
    // Runs have no name service: the address goes into the pod's hosts file.
    const { address } = await lookup(this.#proxyHost);
    return { env: proxyEnv(), hosts: { [EGRESS_HOSTNAME]: address } };
  }

  async register(request: Omit<EgressRequest, "network">, address: string): Promise<void> {
    await this.#admin.register(request.runId, {
      address,
      hosts: [...request.hosts],
      models: [...request.models],
      mcp: [...request.mcp],
      ...(request.registries?.length && { registries: [...request.registries] }),
      ...(request.allowedModels && {
        allowedModels: request.allowedModels.map((list) => [...list]),
      }),
      about: request.about,
    });
  }

  async close(runId: string): Promise<ModelUsage[]> {
    const summary = await this.#admin.unregister(runId);
    if (summary !== undefined) this.#logger.info("egress of run", { runId, ...summary });
    return summary?.usage ?? [];
  }
}
