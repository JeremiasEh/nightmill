import { request } from "node:http";
import type { Secret } from "@nightmill/sdk";
import type { RunSummary } from "../registry.js";
import {
  ADMIN_PREFIX,
  AdminErrorSchema,
  type AdminHealth,
  AdminHealthSchema,
  type RunRegistration,
  RunSummarySchema,
} from "./protocol.js";

export class EgressAdminError extends Error {
  constructor(
    readonly status: number,
    /** What the proxy said, without saying who. */
    readonly reason: string,
  ) {
    super(`egress proxy: ${reason} (HTTP ${status})`);
    this.name = "EgressAdminError";
  }
}

/** The runner's side of the admin API: at a Unix socket, or at a TCP address as in Kubernetes. */
export class EgressAdminClient {
  readonly #timeoutMs: number;

  constructor(
    readonly at: string | { host: string; port: number },
    readonly token: Secret,
    /** How long the proxy may be silent, as one that is gone can be. */
    options: { timeoutMs?: number } = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? 60_000;
  }

  async health(): Promise<AdminHealth> {
    return AdminHealthSchema.parse(await this.#call("GET", "/health"));
  }

  /** Passes on a credential sealed for the proxy; the runner cannot read it either. */
  async setCredential(name: string, sealed: unknown): Promise<void> {
    await this.#call("PUT", `/credentials/${encodeURIComponent(name)}`, { sealed });
  }

  /** Sets up a model provider, as the web interface does. */
  async setProvider(name: string, provider: unknown): Promise<void> {
    await this.#call("PUT", `/providers/${encodeURIComponent(name)}`, provider);
  }

  /** The models a provider lists. */
  async models(name: string): Promise<string[]> {
    const answer = (await this.#call("GET", `/providers/${encodeURIComponent(name)}/models`)) as {
      models?: unknown;
    };
    const { models } = answer;
    return Array.isArray(models) ? models.filter((id): id is string => typeof id === "string") : [];
  }

  async removeProvider(name: string): Promise<void> {
    await this.#call("DELETE", `/providers/${encodeURIComponent(name)}`);
  }

  /** Sets up a package registry, its credential sealed for the proxy. */
  async setRegistry(name: string, registry: unknown): Promise<void> {
    await this.#call("PUT", `/registries/${encodeURIComponent(name)}`, registry);
  }

  async removeRegistry(name: string): Promise<void> {
    await this.#call("DELETE", `/registries/${encodeURIComponent(name)}`);
  }

  async register(runId: string, registration: RunRegistration): Promise<void> {
    await this.#call("PUT", `/runs/${encodeURIComponent(runId)}`, registration);
  }

  /** The run's traffic; undefined if it was not registered. */
  async unregister(runId: string): Promise<RunSummary | undefined> {
    try {
      return RunSummarySchema.parse(
        await this.#call("DELETE", `/runs/${encodeURIComponent(runId)}`),
      );
    } catch (error) {
      if (error instanceof EgressAdminError && error.status === 404) return undefined;
      throw error;
    }
  }

  #call(method: string, path: string, body?: unknown): Promise<unknown> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          ...(typeof this.at === "string"
            ? { socketPath: this.at }
            : { host: this.at.host, port: this.at.port }),
          path: `${ADMIN_PREFIX}${path}`,
          method,
          timeout: this.#timeoutMs,
          headers: {
            authorization: `Bearer ${this.token.reveal()}`,
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 * 1024) response.destroy(new Error("answer too large"));
            else chunks.push(chunk);
          });
          response.on("error", reject);
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = response.statusCode ?? 0;
            let parsed: unknown;
            try {
              parsed = text === "" ? undefined : JSON.parse(text);
            } catch {
              return reject(new EgressAdminError(status, "unexpected answer"));
            }
            if (status >= 400) {
              const error = AdminErrorSchema.safeParse(parsed);
              return reject(
                new EgressAdminError(
                  status,
                  error.success ? error.data.error : "unexpected answer",
                ),
              );
            }
            resolve(parsed);
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.on("timeout", () =>
        outgoing.destroy(new Error(`the egress proxy did not answer within ${this.#timeoutMs} ms`)),
      );
      outgoing.end(payload);
    });
  }
}

export type { RunSummary } from "../registry.js";
export * from "./protocol.js";
