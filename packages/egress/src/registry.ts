import type { Duplex } from "node:stream";
import type { ModelUsage, RunAbout, UsageMeter } from "@nightmill/sdk";

export interface Registration {
  runId: string;
  /** The proxy's address on the run's network: connections to it come from this run. */
  address: string;
  hosts: readonly string[];
  models: readonly string[];
  mcp: readonly string[];
  /** Private package registries it may read. */
  registries?: readonly string[] | undefined;
  /** The models it may call: a model has to be in each list. None: any of `models`. */
  allowedModels?: readonly (readonly string[])[] | undefined;
  about: RunAbout;
}

export interface RunSummary {
  requests: number;
  denied: number;
  bytesSent: number;
  bytesReceived: number;
  /** Tokens by model, as `<provider>/<model>`. */
  usage: ModelUsage[];
}

export class RegisteredRun {
  readonly summary: RunSummary = {
    requests: 0,
    denied: 0,
    bytesSent: 0,
    bytesReceived: 0,
    usage: [],
  };
  /** Sessions that MCP servers gave this run, as `<server> <id>`. */
  readonly sessions = new Set<string>();
  readonly #sockets = new Set<Duplex>();
  /** Answers that are still coming in, and their provider. */
  readonly #meters = new Map<UsageMeter, string>();

  constructor(readonly registration: Registration) {}

  get connections(): number {
    return this.#sockets.size;
  }

  /** Destroyed with the run when it is unregistered. */
  track(socket: Duplex): void {
    if (this.#sockets.has(socket)) return;
    this.#sockets.add(socket);
    socket.once("close", () => this.#sockets.delete(socket));
  }

  /** Adds what the answer used once it is settled, or when the run ends. */
  meter(provider: string, meter: UsageMeter): void {
    this.#meters.set(meter, provider);
  }

  settle(meter: UsageMeter): void {
    const provider = this.#meters.get(meter);
    if (provider === undefined) return;
    this.#meters.delete(meter);
    const used = meter.usage();
    if (used === undefined) return;
    const model = `${provider}/${used.model}`;
    const total = this.summary.usage.find((entry) => entry.model === model);
    if (total === undefined) {
      this.summary.usage.push({ ...used, model });
      return;
    }
    total.inputTokens += used.inputTokens;
    total.outputTokens += used.outputTokens;
    total.cacheReadTokens += used.cacheReadTokens;
    total.cacheWriteTokens += used.cacheWriteTokens;
    total.cacheWriteLongTokens += used.cacheWriteLongTokens;
  }

  closeAll(): void {
    for (const meter of [...this.#meters.keys()]) this.settle(meter);
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }
}

export class RegistrationError extends Error {}

/** Which run is behind which of the proxy's addresses. */
export class Registry {
  readonly #byRun = new Map<string, RegisteredRun>();
  readonly #byAddress = new Map<string, RegisteredRun>();

  register(registration: Registration): void {
    if (this.#byRun.has(registration.runId)) {
      throw new RegistrationError(`run ${registration.runId} is registered already`);
    }
    if (this.#byAddress.has(registration.address)) {
      throw new RegistrationError(`address ${registration.address} belongs to another run`);
    }
    const run = new RegisteredRun(registration);
    this.#byRun.set(registration.runId, run);
    this.#byAddress.set(registration.address, run);
  }

  /** Closes the run's connections; undefined if it was not registered. */
  unregister(runId: string): RunSummary | undefined {
    const run = this.#byRun.get(runId);
    if (run === undefined) return undefined;
    this.#byRun.delete(runId);
    this.#byAddress.delete(run.registration.address);
    run.closeAll();
    return run.summary;
  }

  byAddress(address: string): RegisteredRun | undefined {
    return this.#byAddress.get(address);
  }

  get size(): number {
    return this.#byRun.size;
  }
}
