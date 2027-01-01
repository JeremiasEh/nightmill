import { type IncomingMessage, request } from "node:http";
import { StringDecoder } from "node:string_decoder";
import {
  type ImageBuilder,
  type ImageBuildSpec,
  type Isolation,
  type ModelAccess,
  ModelAccessError,
  type RunHandle,
  type Runner,
  type RunnerEvent,
  RunRejectedError,
  type RunSpec,
  type Secret,
} from "@nightmill/sdk";
import {
  API_PREFIX,
  ErrorBodySchema,
  EventEnvelopeSchema,
  HealthSchema,
  ModelAccessStatusSchema,
  RemovedSchema,
  RunStateSchema,
} from "./protocol.js";

export interface RemoteRunnerOptions {
  /** Unix socket of the runner service. */
  socketPath: string;
  token: Secret;
  /** Attempts to read the events again after a lost connection, in a row. Default 10. */
  reconnectAttempts?: number;
  /** Wait between attempts, doubled each time up to 30 seconds. Default 500 ms. */
  reconnectDelayMs?: number;
}

/** The service answered with an error other than a rejected run. */
export class RunnerServiceError extends Error {
  constructor(
    readonly status: number,
    /** What the service said, without saying who. */
    readonly reason: string,
  ) {
    super(`runner service: ${reason} (HTTP ${status})`);
    this.name = "RunnerServiceError";
  }
}

/** Longest event line accepted from the service. */
const MAX_LINE = 1024 * 1024;

/**
 * A runner behind the runner service. This is how the control plane starts
 * runs: it has no Docker socket, only this client.
 */
export class RemoteRunner implements Runner, ImageBuilder {
  readonly #options: Required<RemoteRunnerOptions>;

  private constructor(
    options: RemoteRunnerOptions,
    readonly isolations: readonly Isolation[],
    /** What registry logins are sealed for; absent if the runner has no sealing key. */
    readonly sealingKey?: string,
  ) {
    this.#options = { reconnectAttempts: 10, reconnectDelayMs: 500, ...options };
  }

  /** The egress proxy's model credentials, through the runner service. */
  readonly modelAccess: ModelAccess = {
    status: async () => {
      try {
        return ModelAccessStatusSchema.parse(await this.#call("GET", "/models")) as Awaited<
          ReturnType<ModelAccess["status"]>
        >;
      } catch (error) {
        throw accessError(error);
      }
    },
    set: async (name, sealed) => {
      try {
        await this.#call("PUT", `/models/credentials/${encodeURIComponent(name)}`, { sealed });
      } catch (error) {
        throw accessError(error);
      }
    },
    setProvider: async (name, provider) => {
      try {
        await this.#call("PUT", `/models/providers/${encodeURIComponent(name)}`, provider);
      } catch (error) {
        throw accessError(error);
      }
    },
    models: async (name) => {
      try {
        const answer = (await this.#call(
          "GET",
          `/models/providers/${encodeURIComponent(name)}/models`,
        )) as { models?: unknown };
        return Array.isArray(answer.models)
          ? answer.models.filter((id): id is string => typeof id === "string")
          : [];
      } catch (error) {
        throw accessError(error, 600);
      }
    },
    removeProvider: async (name) => {
      try {
        await this.#call("DELETE", `/models/providers/${encodeURIComponent(name)}`);
      } catch (error) {
        throw accessError(error);
      }
    },
    setRegistry: async (name, registry) => {
      try {
        await this.#call("PUT", `/models/registries/${encodeURIComponent(name)}`, registry);
      } catch (error) {
        throw accessError(error);
      }
    },
    removeRegistry: async (name) => {
      try {
        await this.#call("DELETE", `/models/registries/${encodeURIComponent(name)}`);
      } catch (error) {
        throw accessError(error);
      }
    },
  };

  /** Connects and asks the service which isolations it offers. */
  /**
   * Connects to the runner service. Waits up to `waitSeconds` while its socket
   * is not there yet, as when both start together.
   */
  static async connect(
    options: RemoteRunnerOptions & { waitSeconds?: number; onWait?: () => void },
  ): Promise<RemoteRunner> {
    const { waitSeconds = 0, onWait, ...rest } = options;
    const probe = new RemoteRunner(rest, []);
    const deadline = Date.now() + waitSeconds * 1000;
    for (let waited = false; ; waited = true) {
      try {
        const health = HealthSchema.parse(await probe.#call("GET", "/health"));
        return new RemoteRunner(rest, health.isolations, health.sealingKey);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const absent = code === "ENOENT" || code === "ECONNREFUSED";
        if (!absent || Date.now() >= deadline) throw error;
        if (!waited) onWait?.();
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  async start(spec: RunSpec): Promise<RunHandle> {
    await this.#call("POST", "/runs", spec);
    return this.#handle(spec.runId);
  }

  async buildImage(spec: ImageBuildSpec): Promise<RunHandle> {
    await this.#call("POST", "/images", spec);
    return this.#handle(spec.buildId);
  }

  /**
   * Removes the run pods that other servers left behind: those of runs not in
   * `running`. Undefined where the runner has none of others, as with Docker.
   */
  async removeStale(running: readonly string[]): Promise<number | undefined> {
    try {
      return RemovedSchema.parse(await this.#call("POST", "/orphans", { running })).removed;
    } catch (error) {
      if (error instanceof RunnerServiceError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** A run or image build started earlier, such as before the control plane restarted. */
  async attach(runId: string): Promise<RunHandle> {
    RunStateSchema.parse(await this.#call("GET", `/runs/${encodeURIComponent(runId)}`));
    return this.#handle(runId);
  }

  #handle(runId: string): RunHandle {
    const path = `/runs/${encodeURIComponent(runId)}`;
    return {
      runId,
      events: () => this.#events(path),
      cancel: async () => {
        await this.#call("POST", `${path}/cancel`);
      },
    };
  }

  /** Reads the events, and again from where it stopped when the connection breaks. */
  async *#events(path: string): AsyncGenerator<RunnerEvent> {
    let after = 0;
    let failures = 0;
    for (;;) {
      try {
        const response = await this.#send("GET", `${path}/events?after=${after}`);
        if (response.statusCode !== 200) throw await serviceError(response);
        for await (const envelope of envelopes(response)) {
          if (envelope.seq !== after + 1) {
            throw new RunnerServiceError(200, `event ${envelope.seq} came after ${after}`);
          }
          after = envelope.seq;
          failures = 0;
          yield envelope.event;
          if (envelope.event.type === "end") return;
        }
        throw new Error("the event stream ended before the run");
      } catch (error) {
        if (error instanceof RunnerServiceError && error.status !== 503) throw error;
        if (++failures > this.#options.reconnectAttempts) throw error;
        const delay = Math.min(30_000, this.#options.reconnectDelayMs * 2 ** (failures - 1));
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.#send(method, path, body);
    const status = response.statusCode ?? 0;
    if (status >= 400) throw await serviceError(response);
    const text = (await readAll(response, MAX_LINE)).toString("utf8");
    return text === "" ? undefined : JSON.parse(text);
  }

  #send(method: string, path: string, body?: unknown): Promise<IncomingMessage> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.#options.socketPath,
          path: `${API_PREFIX}${path}`,
          method,
          headers: {
            authorization: `Bearer ${this.#options.token.reveal()}`,
            ...(payload === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                }),
          },
        },
        resolve,
      );
      outgoing.on("error", reject);
      outgoing.end(payload);
    });
  }
}

/** What the egress proxy refused, as such; anything else as it was. */
function accessError(error: unknown, upTo = 500): unknown {
  if (error instanceof RunnerServiceError && error.status >= 400 && error.status < upTo) {
    return new ModelAccessError(error.status, error.reason);
  }
  return error;
}

async function serviceError(response: IncomingMessage): Promise<Error> {
  const status = response.statusCode ?? 0;
  let parsed: ReturnType<typeof ErrorBodySchema.safeParse> | undefined;
  try {
    parsed = ErrorBodySchema.safeParse(
      JSON.parse((await readAll(response, MAX_LINE)).toString("utf8")),
    );
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) return new RunnerServiceError(status, "unexpected answer");
  if (status === 400 && parsed.data.problems !== undefined) {
    return new RunRejectedError(parsed.data.problems);
  }
  return new RunnerServiceError(status, parsed.data.error);
}

async function readAll(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      response.destroy();
      throw new Error("answer too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseEnvelope(line: string) {
  try {
    return EventEnvelopeSchema.parse(JSON.parse(line));
  } catch {
    throw new RunnerServiceError(200, "malformed event");
  }
}

async function* envelopes(response: IncomingMessage) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of response) {
    pending += decoder.write(chunk as Buffer);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line !== "") yield parseEnvelope(line);
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE) {
      response.destroy();
      throw new RunnerServiceError(200, "event line too long");
    }
  }
}
