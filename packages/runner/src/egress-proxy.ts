import { EgressAdminClient, EgressAdminError } from "@nightmill/egress/client";
import {
  EGRESS_HOSTNAME,
  type Logger,
  type ModelAccess,
  ModelAccessError,
  type ModelUsage,
  type Secret,
} from "@nightmill/sdk";
import type { DockerClient } from "./docker/client.js";
import {
  type EgressAttachment,
  type EgressGateway,
  type EgressRequest,
  proxyEnv,
  wantsEgress,
} from "./egress.js";

export interface ProxyEgressSettings {
  /** Name or id of the egress proxy's container. */
  container: string;
  /** The proxy's admin socket. */
  adminSocket: string;
  token: Secret;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Egress through the nightmill egress proxy. For each run that needs a way
 * out, the proxy's container joins the run's internal network, and the proxy
 * learns which hosts and models connections on that address may reach. A run
 * that needs neither stays without any way out.
 */
export class ProxyEgressGateway implements EgressGateway {
  readonly #docker: DockerClient;
  readonly #container: string;
  readonly #admin: EgressAdminClient;
  readonly #logger: Logger;

  constructor(settings: ProxyEgressSettings, docker: DockerClient, logger: Logger = silent) {
    this.#docker = docker;
    this.#container = settings.container;
    this.#admin = new EgressAdminClient(settings.adminSocket, settings.token);
    this.#logger = logger;
  }

  get modelAccess(): ModelAccess {
    return adminModelAccess(this.#admin);
  }

  /** The model providers the proxy has credentials for. Fails if it is unreachable. */
  async verify(): Promise<string[]> {
    return (await this.#admin.health()).providers;
  }

  async attach(request: EgressRequest): Promise<EgressAttachment> {
    if (!wantsEgress(request)) {
      return { env: {}, hosts: {} };
    }
    const address = await this.#docker.connectNetwork(request.network, this.#container);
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
    return { env: proxyEnv(), hosts: { [EGRESS_HOSTNAME]: address } };
  }

  async close(runId: string): Promise<ModelUsage[]> {
    const summary = await this.#admin.unregister(runId);
    if (summary !== undefined) this.#logger.info("egress of run", { runId, ...summary });
    return summary?.usage ?? [];
  }

  async detach(_runId: string, network: string): Promise<void> {
    await this.#docker.disconnectNetwork(network, this.#container);
  }
}

/** The proxy's model credentials, through its admin API. */
export function adminModelAccess(admin: EgressAdminClient): ModelAccess {
  const refused = async <T>(action: () => Promise<T>, upTo = 500): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof EgressAdminError && error.status >= 400 && error.status < upTo) {
        throw new ModelAccessError(error.status, error.reason);
      }
      throw error;
    }
  };
  return {
    status: async () => {
      const {
        sealingKey,
        credentials,
        managed,
        allowSubscription,
        allowCustom,
        registries,
        webRegistries,
      } = await admin.health();
      return {
        ...(sealingKey ? { sealingKey } : {}),
        credentials: credentials ?? {},
        ...(managed ? { managed } : {}),
        ...(allowSubscription !== undefined ? { allowSubscription } : {}),
        ...(allowCustom !== undefined ? { allowCustom } : {}),
        ...(registries ? { registries } : {}),
        ...(webRegistries ? { webRegistries } : {}),
      };
    },
    set: (name, sealed) => refused(() => admin.setCredential(name, sealed)),
    setProvider: (name, provider) => refused(() => admin.setProvider(name, provider)),
    removeProvider: (name) => refused(() => admin.removeProvider(name)),
    setRegistry: (name, registry) => refused(() => admin.setRegistry(name, registry)),
    removeRegistry: (name) => refused(() => admin.removeRegistry(name)),
    // Also when the provider could not be reached (502): the reason is for the administrator.
    models: (name) => refused(() => admin.models(name), 600),
  };
}
