import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger, Secret } from "@nightmill/sdk";
import { RegistrationError, type Registry } from "../registry.js";
import {
  ADMIN_PREFIX,
  type AdminHealth,
  CredentialInputSchema,
  type CredentialStatus,
  RunRegistrationSchema,
} from "./protocol.js";

/** The model credentials, as `SealedCredentials` keeps them. */
export interface Credentials {
  readonly publicKey: string | undefined;
  /** By model provider. */
  status(): Promise<Record<string, CredentialStatus>>;
  set(name: string, sealed: unknown): Promise<void>;
}

/** Package registries set up in the web interface; errors carry `code` `invalid`, `conflict` or `missing`. */
export interface WebRegistries {
  webRegistries(): Record<string, Record<string, unknown>>;
  set(name: string, input: unknown): Promise<void>;
  remove(name: string): Promise<void>;
}

/** Model providers set up in the web interface; errors carry `code` `invalid` or `conflict`. */
export interface Managed {
  all(): Readonly<Record<string, Record<string, unknown>>>;
  set(name: string, input: unknown): Promise<void>;
  remove(name: string): Promise<void>;
  readonly allowSubscription: boolean;
  /** Whether a model of your own, at an address an admin chooses, may be set up. */
  readonly allowCustom: boolean;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Lets the runner register and unregister runs. See `protocol.ts`. */
export class AdminServer {
  readonly #registry: Registry;
  readonly #providers: () => readonly string[];
  readonly #managed: Managed | undefined;
  readonly #mcp: readonly string[];
  readonly #registries: () => readonly string[];
  readonly #webRegistries: WebRegistries | undefined;
  readonly #credentials: Credentials | undefined;
  readonly #models: ((name: string) => Promise<string[]>) | undefined;
  readonly #token: Buffer;
  readonly #logger: Logger;
  readonly #servers: Server[] = [];

  constructor(options: {
    registry: Registry;
    /** The model providers' names; a function where they can change. */
    providers: readonly string[] | (() => readonly string[]);
    managed?: Managed;
    /** Names of the MCP servers. */
    mcp?: readonly string[];
    /** The package registries' names; a function where they can change. */
    registries?: readonly string[] | (() => readonly string[]);
    webRegistries?: WebRegistries;
    credentials?: Credentials;
    /** The models a provider lists; throws an error with a `status` if it cannot. */
    models?: (name: string) => Promise<string[]>;
    token: Secret;
    logger?: Logger;
  }) {
    const token = options.token.reveal();
    if (token.length < 32) throw new Error("the admin token must have at least 32 characters");
    this.#registry = options.registry;
    const { providers } = options;
    this.#providers = typeof providers === "function" ? providers : () => providers;
    this.#managed = options.managed;
    this.#mcp = options.mcp ?? [];
    const registries = options.registries ?? [];
    this.#registries = typeof registries === "function" ? registries : () => registries;
    this.#webRegistries = options.webRegistries;
    this.#credentials = options.credentials;
    this.#models = options.models;
    this.#token = digest(token);
    this.#logger = options.logger ?? silent;
  }

  #listen(where: { path: string } | { port: number; host: string }): Promise<Server> {
    const server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    this.#servers.push(server);
    return new Promise<Server>((resolve, reject) => {
      server.once("error", reject);
      server.listen(where, () => {
        server.off("error", reject);
        resolve(server);
      });
    });
  }

  /**
   * Listens on a TCP port as well, where the runner is in another pod, as in
   * Kubernetes. The token still decides; a network policy should let only the
   * runner reach the port.
   */
  async listenTcp(port: number, host = "0.0.0.0"): Promise<number> {
    const address = (await this.#listen({ port, host })).address();
    return typeof address === "object" && address !== null ? address.port : port;
  }

  /** Listens on a unix socket that only the owner and the group can use. */
  async listen(socketPath: string): Promise<void> {
    try {
      const stat = await lstat(socketPath);
      if (!stat.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
      await unlink(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await this.#listen({ path: socketPath });
    await chmod(socketPath, 0o660);
  }

  async close(): Promise<void> {
    await Promise.all(
      this.#servers.map((server) => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        return closed;
      }),
    );
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const header = request.headers.authorization ?? "";
      if (
        !header.startsWith("Bearer ") ||
        !timingSafeEqual(digest(header.slice("Bearer ".length)), this.#token)
      ) {
        throw new HttpError(401, "missing or wrong token");
      }
      await this.#route(request, response);
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, { error: error.message });
      } else {
        this.#logger.error("admin request failed", { error: String(error) });
        send(response, 500, { error: "internal error" });
      }
    }
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://egress").pathname;
    const method = request.method ?? "GET";
    if (path === `${ADMIN_PREFIX}/health`) {
      if (method !== "GET") throw new HttpError(405, "use GET");
      const credentials = this.#credentials;
      const health: AdminHealth = {
        providers: [...this.#providers()],
        mcp: [...this.#mcp],
        registries: [...this.#registries()],
        ...(this.#webRegistries ? { webRegistries: this.#webRegistries.webRegistries() } : {}),
        ...(credentials?.publicKey ? { sealingKey: credentials.publicKey } : {}),
        ...(credentials ? { credentials: await credentials.status() } : {}),
        ...(this.#managed
          ? {
              managed: { ...this.#managed.all() },
              allowSubscription: this.#managed.allowSubscription,
              allowCustom: this.#managed.allowCustom,
            }
          : {}),
      };
      return send(response, 200, health);
    }
    const listed = new RegExp(`^${ADMIN_PREFIX}/providers/([a-z0-9-]+)/models$`).exec(path);
    if (listed) {
      if (method !== "GET") throw new HttpError(405, "use GET");
      if (this.#models === undefined) throw new HttpError(404, "the proxy lists no models");
      try {
        return send(response, 200, { models: await this.#models(listed[1] as string) });
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        if (typeof status === "number") throw new HttpError(status, (error as Error).message);
        throw error;
      }
    }
    const provider = new RegExp(`^${ADMIN_PREFIX}/providers/([a-z0-9-]+)$`).exec(path);
    if (provider) {
      const name = provider[1] as string;
      if (this.#managed === undefined)
        throw new HttpError(404, "providers are set in the config file");
      try {
        if (method === "PUT") await this.#managed.set(name, await readJson(request));
        else if (method === "DELETE") await this.#managed.remove(name);
        else throw new HttpError(405, "use PUT or DELETE");
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "invalid") throw new HttpError(400, (error as Error).message);
        if (code === "conflict") throw new HttpError(409, (error as Error).message);
        throw error;
      }
      this.#logger.info(method === "PUT" ? "model provider set up" : "model provider removed", {
        name,
      });
      response.writeHead(204).end();
      return;
    }
    const webRegistry = new RegExp(`^${ADMIN_PREFIX}/registries/([a-z0-9-]+)$`).exec(path);
    if (webRegistry) {
      const name = webRegistry[1] as string;
      if (this.#webRegistries === undefined) {
        throw new HttpError(404, "package registries are set in the proxy's config file");
      }
      try {
        if (method === "PUT") await this.#webRegistries.set(name, await readJson(request));
        else if (method === "DELETE") await this.#webRegistries.remove(name);
        else throw new HttpError(405, "use PUT or DELETE");
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "invalid") throw new HttpError(400, (error as Error).message);
        if (code === "conflict") throw new HttpError(409, (error as Error).message);
        if (code === "missing") throw new HttpError(404, (error as Error).message);
        throw error;
      }
      // Its name only: the address is in the audit log, the credential nowhere.
      this.#logger.info(method === "PUT" ? "package registry set up" : "package registry removed", {
        name,
      });
      response.writeHead(204).end();
      return;
    }
    const credential = new RegExp(`^${ADMIN_PREFIX}/credentials/([a-z0-9_]+)$`).exec(path);
    if (credential) {
      if (method !== "PUT") throw new HttpError(405, "use PUT");
      const name = credential[1] as string;
      const known = Object.values((await this.#credentials?.status()) ?? {}).map(
        (each) => each.name,
      );
      if (this.#credentials === undefined || !known.includes(name)) {
        throw new HttpError(404, `no model provider reads the credential ${name}`);
      }
      const parsed = CredentialInputSchema.safeParse(await readJson(request));
      if (!parsed.success) throw new HttpError(400, "send { sealed }");
      try {
        await this.#credentials.set(name, parsed.data.sealed);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "invalid") throw new HttpError(400, (error as Error).message);
        if (code === "conflict") throw new HttpError(409, (error as Error).message);
        throw error;
      }
      // The name only: never the value, sealed or not.
      this.#logger.info("credential set", { name });
      response.writeHead(204).end();
      return;
    }
    const match = new RegExp(`^${ADMIN_PREFIX}/runs/([^/]+)$`).exec(path);
    const runId = match ? decodeURIComponent(match[1] as string) : undefined;
    if (runId === undefined || !RUN_ID.test(runId)) throw new HttpError(404, "not found");

    if (method === "PUT") {
      const parsed = RunRegistrationSchema.safeParse(await readJson(request));
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        throw new HttpError(400, `invalid registration: ${problems.join("; ")}`);
      }
      const known = this.#providers();
      const unknown = parsed.data.models.filter((name) => !known.includes(name));
      if (unknown.length > 0) {
        throw new HttpError(400, `no credentials for the model provider(s) ${unknown.join(", ")}`);
      }
      const status = (await this.#credentials?.status()) ?? {};
      const missing = parsed.data.models.filter((name) => status[name]?.source === "missing");
      if (missing.length > 0) {
        throw new HttpError(
          400,
          `no credentials for the model provider(s) ${missing.join(", ")}: enter them on nightmill's Setup page`,
        );
      }
      const unknownServers = parsed.data.mcp.filter((name) => !this.#mcp.includes(name));
      if (unknownServers.length > 0) {
        throw new HttpError(400, `no such MCP server(s): ${unknownServers.join(", ")}`);
      }
      const unknownRegistries = (parsed.data.registries ?? []).filter(
        (name) => !this.#registries().includes(name),
      );
      if (unknownRegistries.length > 0) {
        throw new HttpError(400, `no such package registry(s): ${unknownRegistries.join(", ")}`);
      }
      try {
        this.#registry.register({ runId, ...parsed.data });
      } catch (error) {
        if (error instanceof RegistrationError) throw new HttpError(409, error.message);
        throw error;
      }
      this.#logger.info("run registered", { runId, ...parsed.data });
      response.writeHead(204).end();
      return;
    }
    if (method === "DELETE") {
      const summary = this.#registry.unregister(runId);
      if (summary === undefined) throw new HttpError(404, "unknown run");
      this.#logger.info("run unregistered", { runId, ...summary });
      return send(response, 200, summary);
    }
    throw new HttpError(405, "use PUT or DELETE");
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "send application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}
