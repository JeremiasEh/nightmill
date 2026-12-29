import { lookup } from "node:dns/promises";
import {
  EgressAdminClient,
  EgressAdminError,
  type RunRegistration,
  type RunSummary,
} from "@nightmill/egress/client";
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
  /**
   * Keeps a run of another runner registered, one this runner follows now:
   * registered again wherever the proxy lacks it, as after a restart.
   */
  follow(request: Omit<EgressRequest, "network">, address: string): Promise<void>;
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
  async follow() {
    throw new Error("the run asks for egress, but this runner has no egress proxy configured");
  },
  close: async () => [],
};

export interface ProxyPodEgressSettings {
  /** The proxy's admin API, reachable from the runner only. */
  admin: { host: string; port: number };
  /** The proxy's name or address for runs, such as its Service. */
  proxyHost: string;
  /**
   * A name that resolves to every replica of the proxy, such as a headless
   * Service. With it, each run is registered with each replica, again with one
   * that starts later, and its traffic is added up from all of them.
   */
  replicas?: string | undefined;
  /** How often to look for replicas that lack a run, in milliseconds. */
  syncMs?: number | undefined;
  token: Secret;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export class ProxyPodEgress implements PodEgress {
  readonly #admin: EgressAdminClient;
  readonly #settings: ProxyPodEgressSettings;
  readonly #logger: Logger;
  readonly modelAccess: ModelAccess;
  /** The runs registered, for replicas that start later. */
  readonly #active = new Map<string, RunRegistration>();
  readonly #clients = new Map<string, EgressAdminClient>();
  #timer: NodeJS.Timeout | undefined;
  #syncing: Promise<void> | undefined;

  readonly #lookupAll: (name: string) => Promise<string[]>;

  constructor(
    settings: ProxyPodEgressSettings,
    logger: Logger = silent,
    /** Every address of a name; for tests. */
    lookupAll: (name: string) => Promise<string[]> = async (name) =>
      (await lookup(name, { all: true })).map(({ address }) => address),
  ) {
    this.#admin = new EgressAdminClient(settings.admin, settings.token);
    this.#lookupAll = lookupAll;
    this.#settings = settings;
    this.#logger = logger;
    this.modelAccess = adminModelAccess(this.#admin);
  }

  /** Looks for replicas, or the one proxy, that lack a run, such as after a restart; until `stop`. */
  start(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => void this.sync(), this.#settings.syncMs ?? 10_000);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Registers every run with each replica that lacks it, such as one that restarted. */
  sync(): Promise<void> {
    this.#syncing ??= this.#sync().finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  async #sync(): Promise<void> {
    if (this.#active.size === 0) return;
    let replicas: EgressAdminClient[];
    try {
      replicas = await this.#replicas();
    } catch (error) {
      this.#logger.warn("egress proxy replicas not found", { error: String(error) });
      return;
    }
    for (const [runId, registration] of [...this.#active]) {
      for (const replica of replicas) {
        if (!this.#active.has(runId)) break;
        try {
          if (await registered(replica, runId, registration)) {
            this.#logger.info("run registered with an egress proxy replica that lacked it", {
              runId,
              replica: hostOf(replica),
            });
          }
        } catch (error) {
          this.#logger.warn("could not register a run with an egress proxy replica", {
            runId,
            replica: hostOf(replica),
            error: String(error),
          });
        }
      }
    }
  }

  /** Each replica's admin API; the one address without `replicas`. */
  async #replicas(): Promise<EgressAdminClient[]> {
    const name = this.#settings.replicas;
    if (name === undefined) return [this.#admin];
    const found = await this.#lookupAll(name);
    if (found.length === 0) throw new Error(`${name} has no address`);
    return found.map((address) => {
      let client = this.#clients.get(address);
      if (client === undefined) {
        // A replica that just went may not even refuse: wait only briefly.
        client = new EgressAdminClient(
          { host: address, port: this.#settings.admin.port },
          this.#settings.token,
          { timeoutMs: 5_000 },
        );
        this.#clients.set(address, client);
      }
      return client;
    });
  }

  /** The model providers the proxy has credentials for. Fails if it is unreachable. */
  async verify(): Promise<string[]> {
    await this.attachment();
    return (await this.#admin.health()).providers;
  }

  async attachment(): Promise<EgressAttachment> {
    // Runs have no name service: the address goes into the pod's hosts file.
    const { address } = await lookup(this.#settings.proxyHost);
    return { env: proxyEnv(), hosts: { [EGRESS_HOSTNAME]: address } };
  }

  async follow(request: Omit<EgressRequest, "network">, address: string): Promise<void> {
    this.#active.set(request.runId, registrationOf(request, address));
    await this.sync();
  }

  async register(request: Omit<EgressRequest, "network">, address: string): Promise<void> {
    const registration = registrationOf(request, address);
    if (this.#settings.replicas === undefined) {
      await this.#admin.register(request.runId, registration);
      this.#active.set(request.runId, registration);
      return;
    }
    // Every replica, so that any of them lets the run's connections through.
    // One that does not answer gets it from `sync`; one that refuses, refuses
    // the run, as a single proxy would (an address of another run too).
    const replicas = await this.#replicas();
    let reached = 0;
    let unreachable: unknown;
    for (const replica of replicas) {
      try {
        await replica.register(request.runId, registration);
        reached++;
      } catch (error) {
        if (error instanceof EgressAdminError) {
          await this.#unregisterAll(request.runId, replicas);
          throw error;
        }
        unreachable = error;
      }
    }
    if (reached === 0) throw unreachable;
    this.#active.set(request.runId, registration);
  }

  async close(runId: string): Promise<ModelUsage[]> {
    this.#active.delete(runId);
    // A sync under way may still register it: wait for it, then unregister.
    await this.#syncing;
    const summary =
      this.#settings.replicas === undefined
        ? await this.#admin.unregister(runId)
        : await this.#unregisterAll(
            runId,
            // Without the names, at least the one the Service picks.
            await this.#replicas().catch(() => [this.#admin]),
          );
    if (summary !== undefined) this.#logger.info("egress of run", { runId, ...summary });
    return summary?.usage ?? [];
  }

  /** The run's traffic from every replica, added up. A replica that is gone took its share along. */
  async #unregisterAll(
    runId: string,
    replicas: EgressAdminClient[],
  ): Promise<RunSummary | undefined> {
    const summaries = await Promise.allSettled(replicas.map((r) => r.unregister(runId)));
    let total: RunSummary | undefined;
    for (const [index, result] of summaries.entries()) {
      if (result.status === "rejected") {
        this.#logger.warn("could not unregister a run from an egress proxy replica", {
          runId,
          replica: hostOf(replicas[index] as EgressAdminClient),
          error: String(result.reason),
        });
        continue;
      }
      if (result.value !== undefined) total = addSummaries(total, result.value);
    }
    return total;
  }
}

/** Registers the run; false if the replica has it already (or, stale, its address). */
function registrationOf(request: Omit<EgressRequest, "network">, address: string): RunRegistration {
  return {
    address,
    hosts: [...request.hosts],
    models: [...request.models],
    mcp: [...request.mcp],
    ...(request.registries?.length && { registries: [...request.registries] }),
    ...(request.allowedModels && {
      allowedModels: request.allowedModels.map((list) => [...list]),
    }),
    about: request.about,
  };
}

async function registered(
  replica: EgressAdminClient,
  runId: string,
  registration: RunRegistration,
): Promise<boolean> {
  try {
    await replica.register(runId, registration);
    return true;
  } catch (error) {
    if (error instanceof EgressAdminError && error.status === 409) return false;
    throw error;
  }
}

function hostOf(client: EgressAdminClient): string {
  return typeof client.at === "string" ? client.at : client.at.host;
}

export function addSummaries(a: RunSummary | undefined, b: RunSummary): RunSummary {
  if (a === undefined) return { ...b, usage: b.usage.map((u) => ({ ...u })) };
  const usage = a.usage.map((u) => ({ ...u }));
  for (const used of b.usage) {
    const same = usage.find((u) => u.model === used.model);
    if (same === undefined) {
      usage.push({ ...used });
      continue;
    }
    same.inputTokens += used.inputTokens;
    same.outputTokens += used.outputTokens;
    same.cacheReadTokens += used.cacheReadTokens;
    same.cacheWriteTokens += used.cacheWriteTokens;
    same.cacheWriteLongTokens += used.cacheWriteLongTokens;
  }
  return {
    requests: a.requests + b.requests,
    denied: a.denied + b.denied,
    bytesSent: a.bytesSent + b.bytesSent,
    bytesReceived: a.bytesReceived + b.bytesReceived,
    usage,
  };
}
