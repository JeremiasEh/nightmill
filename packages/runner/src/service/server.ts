import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  type ImageBuilder,
  type Logger,
  ModelAccessError,
  type RunHandle,
  type Runner,
  RunRejectedError,
  type Secret,
} from "@nightmill/sdk";
import { z } from "zod";
import {
  API_PREFIX,
  type ErrorBody,
  type Health,
  ImageBuildSpecSchema,
  RunningRunsSchema,
  RunSpecSchema,
  type RunState,
  SealedCredentialSchema,
} from "./protocol.js";

/** A runner whose runs others may leave behind, such as other servers' in one Kubernetes namespace. */
type Runner_ = Runner &
  Partial<ImageBuilder> & {
    removeStale?(running: ReadonlySet<string>): Promise<number>;
    /** Follows a run that another runner started, such as that of a server that is gone. */
    adopt?(runId: string): Promise<RunHandle>;
  };

import { RunLog } from "./run-log.js";

export const RunnerServiceSettings = z.strictObject({
  /** Runs at the same time; further starts are refused with 503. */
  maxConcurrentRuns: z.number().int().positive().default(4),
  /** Largest accepted run spec, in bytes. */
  maxRequestBytes: z
    .number()
    .int()
    .positive()
    .default(8 * 1024 * 1024),
  /** Output kept per run for clients that read again. */
  maxLogBytes: z
    .number()
    .int()
    .positive()
    .default(64 * 1024 * 1024),
  /** How long the events of an ended run stay readable. */
  retentionSeconds: z.number().int().positive().default(3600),
});
export type RunnerServiceSettings = z.infer<typeof RunnerServiceSettings>;
export type RunnerServiceSettingsInput = z.input<typeof RunnerServiceSettings>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(body.error);
  }
}

interface ServiceRun {
  handle: RunHandle;
  log: RunLog;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Serves a runner over HTTP on a unix socket, for a control plane without
 * access to Docker. See `protocol.ts` for the API.
 */
export class RunnerService {
  readonly #runner: Runner_;
  readonly #token: Buffer;
  readonly #settings: RunnerServiceSettings;
  readonly #logger: Logger;
  readonly #runs = new Map<string, ServiceRun>();
  readonly #adopting = new Map<string, Promise<ServiceRun | undefined>>();
  readonly #pumps = new Set<Promise<void>>();
  readonly #server: Server;
  readonly #sweeper: NodeJS.Timeout;
  #closing = false;

  constructor(
    runner: Runner_,
    options: { token: Secret; settings?: RunnerServiceSettingsInput; logger?: Logger },
  ) {
    const token = options.token.reveal();
    if (token.length < 32) throw new Error("the service token must have at least 32 characters");
    this.#runner = runner;
    this.#token = digest(token);
    this.#settings = RunnerServiceSettings.parse(options.settings ?? {});
    this.#logger = options.logger ?? silent;
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    this.#sweeper = setInterval(() => this.sweep(), 60_000);
    this.#sweeper.unref();
  }

  /** Listens on a unix socket that only the owner and the group can use. */
  async listen(socketPath: string): Promise<void> {
    await removeStaleSocket(socketPath);
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(socketPath, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o660);
  }

  /** Stops accepting requests, cancels the active runs and waits for them to end. */
  async close(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#sweeper);
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    for (const run of this.#runs.values()) {
      if (!run.log.ended) await run.handle.cancel().catch(() => {});
    }
    await Promise.allSettled([...this.#pumps]);
    this.#server.closeAllConnections();
    await closed;
  }

  /** Cuts every open connection. Clients read on from the last event they got. */
  dropConnections(): void {
    this.#server.closeAllConnections();
  }

  /** Forgets ended runs older than the retention time. Runs every minute. */
  sweep(now = Date.now()): void {
    const limit = this.#settings.retentionSeconds * 1000;
    for (const [runId, run] of this.#runs) {
      if (run.log.endedAt !== undefined && now - run.log.endedAt >= limit) {
        this.#runs.delete(runId);
      }
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!this.#authorized(request)) {
        throw new HttpError(401, { error: "missing or wrong token" });
      }
      await this.#route(request, response);
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, error.body);
      } else {
        this.#logger.error("request failed", { error: String(error) });
        send(response, 500, { error: "internal error" });
      }
    }
  }

  #authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return false;
    return timingSafeEqual(digest(header.slice("Bearer ".length)), this.#token);
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://runner");
    const parts = url.pathname.startsWith(`${API_PREFIX}/`)
      ? url.pathname.slice(API_PREFIX.length + 1).split("/")
      : [];
    const method = request.method ?? "GET";
    const [resource, runId, action, extra] = parts;

    if (resource === "health" && parts.length === 1) {
      allow(method, "GET");
      const { sealingKey } = this.#runner;
      const health: Health = {
        isolations: [...this.#runner.isolations],
        ...(sealingKey !== undefined && { sealingKey }),
      };
      return send(response, 200, health);
    }
    if (resource === "models") {
      // The control plane passes model credentials on to the egress proxy, sealed for it.
      const access = this.#runner.modelAccess;
      if (access === undefined)
        throw new HttpError(404, { error: "this runner has no egress proxy" });
      if (parts.length === 1) {
        allow(method, "GET");
        return send(response, 200, await access.status());
      }
      if (runId === "credentials" && action !== undefined && parts.length === 3) {
        allow(method, "PUT");
        const parsed = SealedCredentialSchema.safeParse(
          await readJson(request, this.#settings.maxRequestBytes),
        );
        if (!parsed.success) throw new HttpError(400, { error: "send { sealed }" });
        try {
          await access.set(decodeURIComponent(action), parsed.data.sealed);
        } catch (error) {
          if (error instanceof ModelAccessError) {
            throw new HttpError(error.status, { error: error.message });
          }
          throw error;
        }
        response.writeHead(204).end();
        return;
      }
      if (
        runId === "providers" &&
        action !== undefined &&
        extra === "models" &&
        parts.length === 4
      ) {
        allow(method, "GET");
        if (access.models === undefined) {
          throw new HttpError(404, { error: "this egress proxy lists no models" });
        }
        try {
          return send(response, 200, { models: await access.models(decodeURIComponent(action)) });
        } catch (error) {
          if (error instanceof ModelAccessError) {
            throw new HttpError(error.status, { error: error.message });
          }
          throw error;
        }
      }
      if (runId === "registries" && action !== undefined && parts.length === 3) {
        const name = decodeURIComponent(action);
        if (access.setRegistry === undefined || access.removeRegistry === undefined) {
          throw new HttpError(404, {
            error: "this egress proxy takes its package registries from its config file",
          });
        }
        try {
          if (method === "PUT") {
            await access.setRegistry(name, await readJson(request, this.#settings.maxRequestBytes));
          } else if (method === "DELETE") {
            await access.removeRegistry(name);
          } else {
            throw new HttpError(405, { error: "use PUT or DELETE" });
          }
        } catch (error) {
          if (error instanceof ModelAccessError) {
            throw new HttpError(error.status, { error: error.message });
          }
          throw error;
        }
        response.writeHead(204).end();
        return;
      }
      if (runId === "providers" && action !== undefined && parts.length === 3) {
        const name = decodeURIComponent(action);
        if (access.setProvider === undefined || access.removeProvider === undefined) {
          throw new HttpError(404, {
            error: "this egress proxy takes its providers from its config file",
          });
        }
        try {
          if (method === "PUT") {
            await access.setProvider(name, await readJson(request, this.#settings.maxRequestBytes));
          } else if (method === "DELETE") {
            await access.removeProvider(name);
          } else {
            throw new HttpError(405, { error: "use PUT or DELETE" });
          }
        } catch (error) {
          if (error instanceof ModelAccessError) {
            throw new HttpError(error.status, { error: error.message });
          }
          throw error;
        }
        response.writeHead(204).end();
        return;
      }
    }
    if (resource === "orphans" && parts.length === 1) {
      allow(method, "POST");
      if (this.#runner.removeStale === undefined) {
        throw new HttpError(404, { error: "this runner has no runs of others to remove" });
      }
      const parsed = RunningRunsSchema.safeParse(
        await readJson(request, this.#settings.maxRequestBytes),
      );
      if (!parsed.success) throw new HttpError(400, { error: "send { running: [run ids] }" });
      const removed = await this.#runner.removeStale(new Set(parsed.data.running));
      if (removed > 0) this.#logger.info("removed runs left behind", { count: removed });
      return send(response, 200, { removed });
    }
    if (resource === "runs" && parts.length === 1) {
      allow(method, "POST");
      return this.#start(request, response, RunSpecSchema, (spec) => ({
        id: spec.runId,
        start: () => this.#runner.start(spec),
      }));
    }
    if (resource === "images" && parts.length === 1) {
      allow(method, "POST");
      return this.#start(request, response, ImageBuildSpecSchema, (spec) => ({
        id: spec.buildId,
        start: async () => {
          if (this.#runner.buildImage === undefined) {
            throw new RunRejectedError(["this runner builds no images"]);
          }
          return this.#runner.buildImage(spec);
        },
      }));
    }
    if (resource === "runs" && runId !== undefined && extra === undefined) {
      const run = this.#runs.get(runId) ?? (await this.#adopt(runId));
      if (run === undefined) throw new HttpError(404, { error: "unknown run" });
      if (action === undefined) {
        allow(method, "GET");
        const state: RunState = {
          runId,
          state: run.log.ended ? "ended" : "running",
          lastSeq: run.log.lastSeq,
        };
        return send(response, 200, state);
      }
      if (action === "events") {
        allow(method, "GET");
        return this.#stream(url, run, response);
      }
      if (action === "cancel") {
        allow(method, "POST");
        if (!run.log.ended) await run.handle.cancel();
        response.writeHead(202).end();
        return;
      }
    }
    throw new HttpError(404, { error: "not found" });
  }

  /** Starts a run or an image build. From then on both are the same: events that can be read. */
  async #start<T>(
    request: IncomingMessage,
    response: ServerResponse,
    schema: z.ZodType<T>,
    plan: (spec: T) => { id: string; start: () => Promise<RunHandle> },
  ): Promise<void> {
    if (this.#closing) throw new HttpError(503, { error: "the runner service is shutting down" });
    const body = await readJson(request, this.#settings.maxRequestBytes);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const problems = parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "spec"}: ${issue.message}`,
      );
      throw new HttpError(400, { error: "invalid run spec", problems });
    }
    const { id, start } = plan(parsed.data);
    if (this.#runs.has(id)) {
      throw new HttpError(409, { error: `run ${id} exists already` });
    }
    const active = [...this.#runs.values()].filter((run) => !run.log.ended).length;
    if (active >= this.#settings.maxConcurrentRuns) {
      throw new HttpError(503, { error: "the runner is busy" });
    }

    let handle: RunHandle;
    try {
      handle = await start();
    } catch (error) {
      if (error instanceof RunRejectedError) {
        throw new HttpError(400, { error: "run rejected", problems: error.problems });
      }
      throw error;
    }
    const run: ServiceRun = { handle, log: new RunLog(this.#settings.maxLogBytes) };
    this.#runs.set(id, run);
    this.#pump(id, run);
    this.#logger.info("run started", { runId: id });
    send(response, 201, { runId: id });
  }

  /** A run this service does not know, if the runner can follow it; once, if asked twice. */
  #adopt(runId: string): Promise<ServiceRun | undefined> {
    const adopt = this.#runner.adopt;
    if (adopt === undefined || this.#closing || !/^[A-Za-z0-9_-]{1,100}$/.test(runId)) {
      return Promise.resolve(undefined);
    }
    let adopting = this.#adopting.get(runId);
    if (adopting === undefined) {
      adopting = adopt
        .call(this.#runner, runId)
        .then((handle) => {
          const run: ServiceRun = { handle, log: new RunLog(this.#settings.maxLogBytes) };
          this.#runs.set(runId, run);
          this.#pump(runId, run);
          this.#logger.info("run taken over", { runId });
          return run;
        })
        .catch((error: unknown) => {
          this.#logger.info("run not taken over", { runId, reason: String(error) });
          return undefined;
        })
        .finally(() => this.#adopting.delete(runId));
      this.#adopting.set(runId, adopting);
    }
    return adopting;
  }

  /** Copies the runner's events into the run's log. */
  #pump(runId: string, run: ServiceRun): void {
    const pump = (async () => {
      try {
        for await (const event of run.handle.events()) run.log.push(event);
      } catch (error) {
        this.#logger.error("reading run events failed", { runId, error: String(error) });
      }
      if (!run.log.ended) {
        run.log.push({ type: "end", reason: "error", message: "the runner lost the run" });
      }
      this.#logger.info("run ended", { runId });
    })();
    this.#pumps.add(pump);
    void pump.finally(() => this.#pumps.delete(pump));
  }

  async #stream(url: URL, run: ServiceRun, response: ServerResponse): Promise<void> {
    const after = Number(url.searchParams.get("after") ?? "0");
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new HttpError(400, { error: "`after` must be a non-negative integer" });
    }
    const aborted = new AbortController();
    response.on("close", () => aborted.abort());
    response.writeHead(200, {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store",
    });
    for await (const envelope of run.log.read(after, aborted.signal)) {
      if (!response.write(`${JSON.stringify(envelope)}\n`)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            response.off("drain", done);
            response.off("close", done);
            resolve();
          };
          response.on("drain", done);
          response.on("close", done);
        });
      }
    }
    response.end();
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function allow(method: string, expected: string): void {
  if (method !== expected) throw new HttpError(405, { error: `use ${expected}` });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, { error: "send application/json" });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, { error: "request too large" });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "invalid JSON" });
  }
}

/** Removes a socket left by an earlier process, but nothing else. */
async function removeStaleSocket(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (!stat.isSocket()) throw new Error(`${path} exists and is not a socket`);
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
