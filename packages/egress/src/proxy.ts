import { type LookupAddress, lookup as lookupCallback } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  createServer,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  EGRESS_HOSTNAME,
  type Logger,
  type ModelProvider,
  type ModelRequest,
  modelInBody,
  modelInLists,
  RefusedRequest,
  registryEndpoint,
  type UsageMeter,
} from "@nightmill/sdk";
import {
  EventReader,
  filterAnswer,
  type McpServer,
  readRequest,
  refusedCall,
  toolAllowed,
  unsupportedMethod,
} from "./mcp.js";
import {
  MAX_REWRITTEN,
  type PackageRegistry,
  rewritable,
  rewriteAddresses,
  rewriteLocation,
} from "./package-registry.js";
import { Policies } from "./policies.js";
import { hostAllowed, isPublicAddress, normalizeHost, plainAddress } from "./policy.js";
import type { RegisteredRun, Registry } from "./registry.js";

export interface EgressProxyOptions {
  registry: Registry;
  /**
   * How a connection is matched to its run: by the proxy's own address on the
   * run's network (`local`, with Docker: a network for each run), or by the
   * address the connection comes from (`source`, with Kubernetes: one network,
   * an address for each run's pod).
   */
  identifyBy?: "local" | "source";
  /** Model providers by name, such as `anthropic`. */
  providers: ReadonlyMap<string, ModelProvider>;
  /** MCP servers by name. */
  mcp?: ReadonlyMap<string, McpServer>;
  /** Private package registries by name, read-only. */
  packageRegistries?: ReadonlyMap<string, PackageRegistry>;
  /** What no run may do, whatever else allows it. */
  policies?: Policies;
  logger?: Logger;
  /** Ports a run may open tunnels to. Default: 443 only. */
  ports?: readonly number[];
  /** A tunnel without traffic for this long is closed. Default 600. */
  idleTimeoutSeconds?: number;
  /** Open connections per run. Default 64. */
  maxConnectionsPerRun?: number;
  /** For tests: resolves a hostname to addresses. */
  lookup?: (host: string) => Promise<string[]>;
  /** For tests: which resolved addresses a run may reach. Default: public ones only. */
  addressAllowed?: (address: string) => boolean;
}

/** Headers that belong to one connection, not to the request. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);
/** Whatever a run sends here is replaced by the provider's credential. */
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key", "cookie"]);

const MCP_PATH = /^\/mcp\/([^/?#]+)$/;
const MAX_MCP_REQUEST = 4 * 1024 * 1024;
const MAX_MCP_ANSWER = 16 * 1024 * 1024;
/**
 * For a provider that signs requests and so reads them whole: a long context,
 * with images. As much as Anthropic's API takes.
 */
const MAX_PREPARED_REQUEST = 32 * 1024 * 1024;
const MAX_MODEL_LIST = 4 * 1024 * 1024;
const MODEL_PATH = /^\/model\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/;
const REGISTRY_PATH = /^\/registry\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/;

interface Entry {
  runId: string | undefined;
  kind: "tunnel" | "model" | "mcp" | "registry";
  target: string;
  started: number;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * The only way out of a run. It does three things, for registered runs only:
 *
 * - `CONNECT host:443`: a TLS tunnel to an allowed host. The proxy resolves the
 *   name and refuses private addresses. It cannot read the traffic.
 * - `/model/<provider>/...`: forwards to the provider's API and adds the
 *   credential, replacing whatever the run sent.
 * - `/mcp/<server>`: forwards calls of allowed tools to an MCP server, with its
 *   credential.
 *
 * Everything else is refused, plain HTTP to the internet included. Every
 * decision is logged without credentials.
 */
/** Why the models of a provider cannot be listed, with an HTTP status. */
export class ModelListError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ModelListError";
  }
}

export class EgressProxy {
  readonly #registry: Registry;
  readonly #providers: ReadonlyMap<string, ModelProvider>;
  readonly #mcpServers: ReadonlyMap<string, McpServer>;
  readonly #packageRegistries: ReadonlyMap<string, PackageRegistry>;
  readonly #policies: Policies;
  readonly #logger: Logger;
  readonly #ports: readonly number[];
  readonly #idleMs: number;
  readonly #maxConnections: number;
  readonly #lookup: (host: string) => Promise<string[]>;
  readonly #addressAllowed: (address: string) => boolean;
  readonly #identifyBy: "local" | "source";
  readonly #server: Server;
  readonly #modelLists = new Map<string, { upstream: string; models: string[]; until: number }>();
  /** Own agents: a proxy configured in the environment must never apply here. */
  readonly #agents = {
    http: new HttpAgent({ keepAlive: true }),
    https: new HttpsAgent({ keepAlive: true }),
    /** For providers that check addresses: no connection is kept, so each is looked up anew. */
    checkedHttp: new HttpAgent({ keepAlive: false }),
    checkedHttps: new HttpsAgent({ keepAlive: false }),
  };

  constructor(options: EgressProxyOptions) {
    this.#registry = options.registry;
    this.#providers = options.providers;
    this.#mcpServers = options.mcp ?? new Map();
    this.#packageRegistries = options.packageRegistries ?? new Map();
    this.#policies = options.policies ?? new Policies("");
    this.#logger = options.logger ?? silent;
    this.#ports = options.ports ?? [443];
    this.#idleMs = (options.idleTimeoutSeconds ?? 600) * 1000;
    this.#maxConnections = options.maxConnectionsPerRun ?? 64;
    this.#lookup =
      options.lookup ??
      (async (host) => (await dnsLookup(host, { all: true })).map((entry) => entry.address));
    this.#addressAllowed = options.addressAllowed ?? isPublicAddress;
    this.#identifyBy = options.identifyBy ?? "local";
    this.#server = createServer({ headersTimeout: 30_000, requestTimeout: 0 });
    this.#server.on("connect", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.#tunnel(request, socket as Socket, head).catch((error: unknown) => {
        this.#logger.error("tunnel failed", { error: String(error) });
        socket.destroy();
      });
    });
    this.#server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      void this.#request(request, response).catch((error: unknown) => {
        this.#logger.error("request failed", { error: String(error) });
        response.destroy();
      });
    });
  }

  /**
   * The models a provider offers, as it lists them, for choosing them in the
   * web interface. With its credential, as its own requests go; kept for ten
   * minutes.
   */
  async models(name: string): Promise<string[]> {
    const provider = this.#providers.get(name);
    if (provider === undefined) throw new ModelListError(404, `there is no model provider ${name}`);
    if (provider.models === undefined) {
      throw new ModelListError(404, `the model provider ${name} does not list its models`);
    }
    const cached = this.#modelLists.get(name);
    if (
      cached !== undefined &&
      cached.upstream === provider.upstream &&
      cached.until > Date.now()
    ) {
      return cached.models;
    }
    const upstream = new URL(provider.upstream);
    const target = new URL(
      `${upstream.pathname.replace(/\/+$/, "")}${provider.models.path}`,
      upstream,
    );
    let credential: Awaited<ReturnType<ModelProvider["credential"]>>;
    try {
      credential = await provider.credential();
    } catch {
      throw new ModelListError(502, `no credential for the model provider ${name}`);
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      ...provider.models.headers,
    };
    for (const [header, value] of Object.entries(provider.authHeaders(credential))) {
      headers[header.toLowerCase()] = value.reveal();
    }
    const allow = provider.allowAddress?.bind(provider);
    if (allow !== undefined) {
      const host = target.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host) !== 0 && !allow(host)) {
        throw new ModelListError(
          403,
          `the model provider ${name} points at an address it may not reach`,
        );
      }
    }
    const secure = target.protocol === "https:";
    const text = await new Promise<string>((resolve, reject) => {
      const outgoing = (secure ? httpsRequest : httpRequest)(target, {
        method: "GET",
        headers,
        timeout: 10_000,
        agent: allow
          ? secure
            ? this.#agents.checkedHttps
            : this.#agents.checkedHttp
          : secure
            ? this.#agents.https
            : this.#agents.http,
        ...(allow ? { lookup: checkedLookup(allow) } : {}),
      });
      outgoing.on("timeout", () => outgoing.destroy(new Error("timed out")));
      outgoing.on("error", (error) =>
        reject(
          new ModelListError(502, `cannot reach the model provider ${name}: ${error.message}`),
        ),
      );
      outgoing.on("response", (answer) => {
        if (answer.statusCode !== 200) {
          answer.resume();
          return reject(
            new ModelListError(502, `the model provider ${name} answered ${answer.statusCode}`),
          );
        }
        void readBody(answer, MAX_MODEL_LIST).then((body) =>
          body === undefined
            ? reject(new ModelListError(502, `the model provider ${name} listed too much`))
            : resolve(body),
        );
      });
      outgoing.end();
    });
    let models: string[];
    try {
      const data = (JSON.parse(text) as { data?: unknown }).data;
      if (!Array.isArray(data)) throw new Error("no data");
      models = data
        .map((entry) => (entry as { id?: unknown })?.id)
        .filter((id): id is string => typeof id === "string" && /^\S{1,200}$/.test(id));
    } catch {
      throw new ModelListError(502, `the model provider ${name} listed its models in another form`);
    }
    models = [...new Set(models)].sort().slice(0, 2000);
    this.#modelLists.set(name, {
      upstream: provider.upstream,
      models,
      until: Date.now() + 600_000,
    });
    this.#logger.info("listed the models of a provider", { provider: name, models: models.length });
    return models;
  }

  listen(port: number, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        const address = this.#server.address();
        resolve(typeof address === "object" && address !== null ? address.port : port);
      });
    });
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    for (const agent of Object.values(this.#agents)) agent.destroy();
    await closed;
  }

  #runOf(socket: Socket): RegisteredRun | undefined {
    return this.#registry.byAddress(
      plainAddress(this.#identifyBy === "source" ? socket.remoteAddress : socket.localAddress),
    );
  }

  #log(entry: Entry, fields: Record<string, unknown>): void {
    this.#logger.info("egress", {
      runId: entry.runId,
      kind: entry.kind,
      target: entry.target,
      ms: Date.now() - entry.started,
      ...fields,
    });
  }

  /** Refuses with a status and a reason the run may see. */
  #deny(entry: Entry, run: RegisteredRun | undefined, status: number, reason: string): string {
    if (run !== undefined) run.summary.denied++;
    this.#log(entry, { decision: "denied", status, reason });
    return `nightmill egress: ${reason}\n`;
  }

  async #tunnel(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    const run = this.#runOf(client);
    const entry: Entry = {
      runId: run?.registration.runId,
      kind: "tunnel",
      target: request.url ?? "",
      started: Date.now(),
    };
    const refuse = (status: number, reason: string) => {
      const body = this.#deny(entry, run, status, reason);
      client.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    };
    client.on("error", () => client.destroy());

    if (run === undefined) return refuse(403, "unknown source");
    run.summary.requests++;
    if (run.connections >= this.#maxConnections) return refuse(429, "too many connections");
    run.track(client);

    const authority = /^([^:[\]/]+):(\d{1,5})$/.exec(request.url ?? "");
    const host = authority ? normalizeHost(authority[1] as string) : undefined;
    const port = Number(authority?.[2]);
    if (host === undefined) return refuse(400, "expected `CONNECT <hostname>:<port>`");
    entry.target = `${host}:${port}`;
    if (!this.#ports.includes(port)) return refuse(403, `port ${port} is not allowed`);
    if (!hostAllowed(host, run.registration.hosts)) {
      return refuse(403, `${host} is not on the run's allowlist`);
    }

    const { runId, about } = run.registration;
    const policy = this.#policies.connect(runId, about, host);
    if (!policy.allowed) return refuse(403, policy.reason);

    let addresses: string[];
    try {
      addresses = await this.#lookup(host);
    } catch {
      return refuse(502, `cannot resolve ${host}`);
    }
    const address = addresses.find((candidate) => this.#addressAllowed(candidate));
    if (address === undefined) return refuse(403, `${host} resolves only to blocked addresses`);
    if (client.destroyed) return;

    const upstream = netConnect({ host: address, port });
    run.track(upstream);
    let open = false;
    upstream.once("connect", () => {
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", () => {
      if (!open) return refuse(502, `cannot connect to ${host}:${port}`);
      client.destroy();
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => {
      client.destroy();
      if (!open) return;
      run.summary.bytesSent += upstream.bytesWritten;
      run.summary.bytesReceived += upstream.bytesRead;
      this.#log(entry, {
        decision: "allowed",
        address,
        bytesSent: upstream.bytesWritten,
        bytesReceived: upstream.bytesRead,
      });
    });
    for (const socket of [client, upstream]) {
      socket.setTimeout(this.#idleMs, () => {
        client.destroy();
        upstream.destroy();
      });
    }
  }

  async #request(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const run = this.#runOf(request.socket);
    let path = request.url ?? "/";
    const entry: Entry = {
      runId: run?.registration.runId,
      kind: "model",
      target: `${request.method} ${path.split("?")[0]}`,
      started: Date.now(),
    };
    const refuse = (status: number, reason: string) => {
      const body = this.#deny(entry, run, status, reason);
      response.writeHead(status, {
        "content-type": "text/plain",
        "content-length": Buffer.byteLength(body),
      });
      response.end(body);
    };

    if (run === undefined) return refuse(403, "unknown source");
    run.summary.requests++;
    run.track(request.socket);

    if (!path.startsWith("/")) {
      // Absolute form: the client sent a plain-HTTP request through the proxy.
      let url: URL;
      try {
        url = new URL(path);
      } catch {
        return refuse(400, "malformed request target");
      }
      if (url.hostname !== EGRESS_HOSTNAME) {
        return refuse(403, "plain HTTP is not allowed; use HTTPS");
      }
      path = `${url.pathname}${url.search}`;
      entry.target = `${request.method} ${url.pathname}`;
    }

    const server = MCP_PATH.exec(path)?.[1];
    if (server !== undefined) {
      entry.kind = "mcp";
      entry.target = server;
      return this.#mcp(run, server, entry, refuse, request, response);
    }
    const registry = REGISTRY_PATH.exec(path);
    if (registry !== null) {
      entry.kind = "registry";
      return this.#packageRegistry(run, registry, entry, refuse, request, response);
    }
    const match = MODEL_PATH.exec(path);
    if (match === null) {
      return refuse(404, "use /model/<provider>/..., /mcp/<server> or /registry/<name>/...");
    }
    const name = match[1] as string;
    const rest = match[2] ?? "/";
    const query = match[3] ?? "";
    const provider = this.#providers.get(name);
    if (provider === undefined || !run.registration.models.includes(name)) {
      return refuse(403, `the run may not use the model provider ${name}`);
    }
    // A server may read encoded slashes and backslashes as slashes.
    const segments = rest.replace(/%2f|%5c|\\/gi, "/").split("/");
    if (segments.some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      return refuse(400, "dot segments are not allowed");
    }

    const upstream = new URL(provider.upstream);
    const basePath = upstream.pathname.replace(/\/+$/, "");
    let target = new URL(`${basePath}${rest}${query}`, upstream);
    // As the URL parser read it: never outside the provider's address.
    if (target.origin !== upstream.origin || !`${target.pathname}/`.startsWith(`${basePath}/`)) {
      return refuse(400, "the path leads outside the model provider's address");
    }
    let headers = forwardHeaders(request.headers);
    let credential: Awaited<ReturnType<ModelProvider["credential"]>>;
    try {
      credential = await provider.credential();
    } catch (error) {
      this.#logger.error("model credential unavailable", {
        provider: name,
        error: withCause(error),
      });
      return refuse(502, `no credential for the model provider ${name}`);
    }
    for (const [header, value] of Object.entries(provider.authHeaders(credential))) {
      headers[header.toLowerCase()] = value.reveal();
    }

    // Only a plain answer can be read along.
    if (provider.meter !== undefined) headers["accept-encoding"] = "identity";

    let body: Buffer | undefined;
    // Where the run may call only some models: the one the request names has to be among them.
    const limits = run.registration.allowedModels;
    if (limits !== undefined && limits.length > 0) {
      body = await readBytes(request, MAX_PREPARED_REQUEST);
      if (body === undefined) return refuse(413, "the request is too large");
      const method = request.method ?? "GET";
      const asked = provider.modelOf
        ? provider.modelOf({ method, path: rest, body })
        : modelInBody(body);
      if (asked === undefined) {
        if (method !== "GET" && method !== "HEAD") {
          return refuse(403, "the run may only call the models it is allowed, and this names none");
        }
      } else if (!modelInLists(`${name}/${asked}`, limits)) {
        return refuse(403, `the run may not use the model ${name}/${asked}`);
      }
      entry.target = `${entry.target} ${asked ?? ""}`.trim();
    }
    if (provider.prepare !== undefined) {
      body ??= await readBytes(request, MAX_PREPARED_REQUEST);
      if (body === undefined) return refuse(413, "the request is too large");
      const plain: Record<string, string> = {};
      for (const [header, value] of Object.entries(headers)) {
        if (value !== undefined)
          plain[header] = Array.isArray(value) ? value.join(", ") : String(value);
      }
      let prepared: ModelRequest;
      try {
        prepared = await provider.prepare(
          { method: request.method ?? "GET", url: target, headers: plain, body },
          credential,
        );
      } catch (error) {
        if (error instanceof RefusedRequest) return refuse(error.status, error.message);
        this.#logger.error("a model request could not be prepared", {
          provider: name,
          error: String(error),
        });
        return refuse(502, `cannot prepare the request for the model provider ${name}`);
      }
      // A provider rewrites the path, never the host: the credential is for that one.
      if (prepared.url.origin !== upstream.origin) {
        return refuse(502, `the model provider ${name} wanted to send the request elsewhere`);
      }
      target = prepared.url;
      body = prepared.body;
      headers = { ...prepared.headers, "content-length": String(body.length) };
    }

    // A provider set up in the web interface says where it may not go; checked as it connects.
    const allow = provider.allowAddress?.bind(provider);
    if (allow !== undefined) {
      const host = target.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host) !== 0 && !allow(host)) {
        return refuse(403, `the model provider ${name} points at an address it may not reach`);
      }
    }
    const secure = target.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;
    let bytesSent = 0;
    let bytesReceived = 0;
    let status = 0;
    let meter: UsageMeter | undefined;
    const outgoing = send(target, {
      method: request.method,
      headers,
      // With a check, a connection of its own: one kept open for another provider is not checked.
      agent: allow
        ? secure
          ? this.#agents.checkedHttps
          : this.#agents.checkedHttp
        : secure
          ? this.#agents.https
          : this.#agents.http,
      ...(allow ? { lookup: checkedLookup(allow) } : {}),
    });
    outgoing.on("response", (answer) => {
      status = answer.statusCode ?? 502;
      response.writeHead(status, responseHeaders(answer.headers));
      if (status >= 200 && status < 300) {
        meter = provider.meter?.(answer.headers["content-type"] ?? "", { path: target.pathname });
        if (meter !== undefined) run.meter(name, meter);
      }
      answer.on("data", (chunk: Buffer) => {
        bytesReceived += chunk.length;
        meter?.write(chunk);
      });
      answer.pipe(response);
    });
    outgoing.on("error", () => {
      if (!response.headersSent) return refuse(502, `cannot reach the model provider ${name}`);
      response.destroy();
    });
    if (body !== undefined) {
      bytesSent = body.length;
      // Read whole: its length is known.
      outgoing.removeHeader("transfer-encoding");
      outgoing.setHeader("content-length", String(body.length));
      outgoing.end(body);
    } else {
      request.on("data", (chunk: Buffer) => {
        bytesSent += chunk.length;
      });
      request.pipe(outgoing);
    }
    response.on("close", () => {
      if (!response.writableFinished) outgoing.destroy();
      if (meter !== undefined) run.settle(meter);
      if (status === 0) return;
      run.summary.bytesSent += bytesSent;
      run.summary.bytesReceived += bytesReceived;
      this.#log(entry, { decision: "allowed", provider: name, status, bytesSent, bytesReceived });
    });
  }

  /**
   * Reads from a private package registry, with its credential. Only GET and
   * HEAD: a run can install packages, never publish or delete them. The
   * registry's own addresses in its answers point at the proxy, so that
   * packages are fetched the same way.
   */
  async #packageRegistry(
    run: RegisteredRun,
    match: RegExpExecArray,
    entry: Entry,
    refuse: (status: number, reason: string) => void,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const name = match[1] as string;
    const rest = match[2] ?? "/";
    const query = match[3] ?? "";
    entry.target = `${request.method} ${name}${rest}`;
    const registry = this.#packageRegistries.get(name);
    if (registry === undefined || !(run.registration.registries ?? []).includes(name)) {
      return refuse(403, `the run may not use the package registry ${name}`);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return refuse(405, "package registries are read-only: only GET and HEAD");
    }
    // A server may read encoded slashes and backslashes as slashes; npm sends `@scope%2fname`.
    const segments = rest.replace(/%2f|%5c|\\/gi, "/").split("/");
    if (segments.some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      return refuse(400, "dot segments are not allowed");
    }
    const upstream = new URL(registry.url);
    const base = `${upstream.origin}${upstream.pathname.replace(/\/+$/, "")}`;
    // As runs reach it, whatever port the proxy listens on inside.
    const local = registryEndpoint(name);
    const target = new URL(`${base}${rest}${query}`);
    // As the URL parser reads it, backslashes and encoded dots included: never outside the registry.
    if (
      target.origin !== upstream.origin ||
      !`${target.pathname}/`.startsWith(`${new URL(base).pathname}/`)
    ) {
      return refuse(400, "the path leads outside the registry");
    }
    const headers = forwardHeaders(request.headers);
    delete headers.host;
    // Read whole to be rewritten, so plain.
    headers["accept-encoding"] = "identity";
    try {
      for (const [key, value] of Object.entries(await registry.headers())) {
        headers[key] = value.reveal();
      }
    } catch (error) {
      this.#logger.error("package registry credential unavailable", {
        registry: name,
        error: String(error),
      });
      return refuse(502, `no credential for the package registry ${name}`);
    }
    const secure = target.protocol === "https:";
    // One set up in the web interface: only to addresses it may reach, also after a lookup.
    const allow = registry.allowAddress;
    if (allow !== undefined) {
      const host = target.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host) !== 0 && !allow(host)) {
        return refuse(403, `the package registry ${name} points at an address it may not reach`);
      }
    }
    let status = 0;
    let bytesReceived = 0;
    const outgoing = (secure ? httpsRequest : httpRequest)(target, {
      method: request.method,
      headers,
      agent: allow
        ? secure
          ? this.#agents.checkedHttps
          : this.#agents.checkedHttp
        : secure
          ? this.#agents.https
          : this.#agents.http,
      timeout: this.#idleMs,
      ...(allow ? { lookup: checkedLookup(allow) } : {}),
    });
    response.on("close", () => {
      if (!response.writableFinished) outgoing.destroy();
      if (status === 0) return;
      run.summary.bytesReceived += bytesReceived;
      this.#log(entry, { decision: "allowed", registry: name, status, bytesReceived });
    });
    outgoing.on("error", () => {
      if (!response.headersSent) return refuse(502, `cannot reach the package registry ${name}`);
      response.destroy();
    });
    outgoing.on("timeout", () => outgoing.destroy(new Error("timed out")));
    outgoing.on("response", async (answer) => {
      status = answer.statusCode ?? 502;
      const out = responseHeaders(answer.headers);
      const location = answer.headers.location;
      if (typeof location === "string") {
        out.location = rewriteLocation(new URL(location, target).href, base, local);
      }
      const length = Number(answer.headers["content-length"] ?? Number.NaN);
      const rewrite =
        request.method === "GET" &&
        rewritable(answer.headers["content-type"]) &&
        !(length > MAX_REWRITTEN) &&
        (answer.headers["content-encoding"] ?? "identity") === "identity";
      if (!rewrite) {
        response.writeHead(status, out);
        answer.on("data", (chunk: Buffer) => {
          bytesReceived += chunk.length;
        });
        answer.pipe(response);
        return;
      }
      const body = await readBytes(answer, MAX_REWRITTEN);
      if (body === undefined) {
        status = 0;
        return refuse(502, `an answer of the package registry ${name} is too large to read`);
      }
      bytesReceived = body.length;
      const text = Buffer.from(rewriteAddresses(body.toString("utf8"), base, local), "utf8");
      out["content-length"] = String(text.length);
      delete out.etag;
      response.writeHead(status, out);
      response.end(text);
    });
    outgoing.end();
  }

  /** The MCP transport "Streamable HTTP", as far as it takes to call tools. */
  async #mcp(
    run: RegisteredRun,
    name: string,
    entry: Entry,
    refuse: (status: number, reason: string) => void,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const server = this.#mcpServers.get(name);
    if (server === undefined || !run.registration.mcp.includes(name)) {
      return refuse(403, `the run may not use the MCP server ${name}`);
    }
    const end = request.method === "DELETE";
    // Without a stream of its own (GET), a server answers within the request. That is allowed.
    if (request.method !== "POST" && !end) {
      response.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    const header = (key: string) => {
      const value = request.headers[key];
      return typeof value === "string" ? value : undefined;
    };
    const session = header("mcp-session-id");
    if (session !== undefined && !run.sessions.has(`${name} ${session}`)) {
      return refuse(404, "not a session of this run");
    }

    const answer = (body: unknown) => {
      const text = JSON.stringify(body);
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      response.end(text);
    };
    let payload: string | undefined;
    let asked: { id: string | number; method: string } | undefined;
    if (!end) {
      const body = await readBody(request, MAX_MCP_REQUEST);
      if (body === undefined) return refuse(413, "the request is too large");
      let wanted: ReturnType<typeof readRequest>;
      try {
        wanted = readRequest(body);
      } catch (error) {
        return refuse(400, (error as Error).message);
      }
      if (wanted.type === "ignore") {
        response.writeHead(202).end();
        return;
      }
      if (wanted.type === "unsupported") {
        return answer(unsupportedMethod(wanted.id, wanted.method));
      }
      if (wanted.type === "call") {
        const { id, tool, args } = wanted;
        entry.target = `${name} ${tool}`;
        const { runId, about } = run.registration;
        const policy = toolAllowed(tool, server.tools)
          ? this.#policies.callTool(runId, about, { server: name, tool, args })
          : ({ allowed: false, reason: `the tool ${tool} is not allowed` } as const);
        if (!policy.allowed) {
          this.#deny(entry, run, 200, policy.reason);
          return answer(refusedCall(id, policy.reason));
        }
        asked = { id, method: "tools/call" };
      } else {
        entry.target = `${name} ${wanted.method}`;
        if (wanted.type === "forward") asked = { id: wanted.id, method: wanted.method };
      }
      payload = JSON.stringify(wanted.message);
    }

    const version = header("mcp-protocol-version");
    const headers: OutgoingHttpHeaders = {
      accept: "application/json, text/event-stream",
      "accept-encoding": "identity",
      "user-agent": "nightmill",
      ...(payload !== undefined && {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      }),
      ...(session !== undefined && { "mcp-session-id": session }),
      ...(version !== undefined && { "mcp-protocol-version": version }),
    };
    try {
      for (const [key, value] of Object.entries(await server.headers())) {
        headers[key] = value.reveal();
      }
    } catch (error) {
      this.#logger.error("MCP credential unavailable", { server: name, error: String(error) });
      return refuse(502, `no credential for the MCP server ${name}`);
    }

    const target = new URL(server.url);
    const secure = target.protocol === "https:";
    const outgoing = (secure ? httpsRequest : httpRequest)(target, {
      method: end ? "DELETE" : "POST",
      headers,
      agent: secure ? this.#agents.https : this.#agents.http,
      timeout: this.#idleMs,
    });
    let bytesReceived = 0;
    let status = 0;
    response.on("close", () => {
      outgoing.destroy();
      if (status === 0) return;
      const bytesSent = payload === undefined ? 0 : Buffer.byteLength(payload);
      run.summary.bytesSent += bytesSent;
      run.summary.bytesReceived += bytesReceived;
      this.#log(entry, { decision: "allowed", status, bytesSent, bytesReceived });
    });
    const fail = (reason: string) => {
      this.#logger.warn("MCP server failed", { server: name, reason });
      if (!response.headersSent) return refuse(502, `the MCP server ${name} ${reason}`);
      response.destroy();
    };
    outgoing.on("timeout", () => outgoing.destroy(new Error("timeout")));
    outgoing.on("error", () => {
      if (!response.writableEnded) fail("cannot be reached");
    });
    outgoing.on("response", (upstream) => {
      status = upstream.statusCode ?? 502;
      upstream.on("error", () => fail("broke off its answer"));
      if (status < 200 || status >= 300) {
        upstream.resume();
        // 404: the session is over, and the run has to start a new one.
        if (status === 404 && session !== undefined) return refuse(404, "the session is over");
        // Not passed on as it is: a 401 would make the agent try to log in.
        return fail(`answers with status ${status}`);
      }
      const started = upstream.headers["mcp-session-id"];
      if (typeof started === "string" && asked?.method === "initialize") {
        run.sessions.add(`${name} ${started}`);
        response.setHeader("mcp-session-id", started);
      }
      if (asked === undefined) {
        upstream.resume();
        response.writeHead(202).end();
        return;
      }
      const about = asked;
      const filter = (text: string) => {
        const message = filterAnswer(JSON.parse(text), about, server.tools);
        return message === undefined ? undefined : JSON.stringify(message);
      };
      const type = (upstream.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      if (type === "text/event-stream") {
        const events = new EventReader(MAX_MCP_ANSWER);
        response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
        upstream.on("data", (chunk: Buffer) => {
          bytesReceived += chunk.length;
          try {
            for (const data of events.write(chunk)) {
              const text = data.trim() === "" ? undefined : filter(data);
              if (text !== undefined) response.write(`event: message\ndata: ${text}\n\n`);
            }
          } catch (error) {
            fail(`sent something unexpected: ${(error as Error).message}`);
          }
        });
        upstream.on("end", () => response.end());
        return;
      }
      void readBody(upstream, MAX_MCP_ANSWER).then(
        (text) => {
          bytesReceived += Buffer.byteLength(text ?? "");
          let filtered: string | undefined;
          try {
            filtered = text === undefined ? undefined : filter(text);
          } catch {
            // Not JSON.
          }
          if (filtered === undefined) return fail("sent something unexpected");
          answer(JSON.parse(filtered));
        },
        () => fail("broke off its answer"),
      );
    });
    outgoing.end(payload);
  }
}

/** Undefined if it is larger than `limit`. */
async function readBody(message: IncomingMessage, limit: number): Promise<string | undefined> {
  return (await readBytes(message, limit))?.toString("utf8");
}

async function readBytes(message: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += (chunk as Buffer).length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function connectionHeaders(headers: IncomingHttpHeaders): Set<string> {
  const listed = (headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...HOP_BY_HOP, ...listed]);
}

function forwardHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const drop = connectionHeaders(headers);
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || drop.has(name) || CREDENTIAL_HEADERS.has(name)) continue;
    result[name] = value;
  }
  return result;
}

function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const drop = connectionHeaders(headers);
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || drop.has(name) || name === "set-cookie") continue;
    result[name] = value;
  }
  return result;
}

/** A DNS lookup that fails if any address of the name is not allowed. */
function checkedLookup(allow: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookupCallback(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, "", 0);
      const refused = addresses.find(({ address }) => !allow(address));
      if (refused !== undefined || addresses.length === 0) {
        const problem = Object.assign(new Error(`${hostname} resolves to an address not allowed`), {
          code: "EREFUSED",
        });
        return callback(problem, "", 0);
      }
      if (options.all)
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
      const first = addresses[0] as LookupAddress;
      callback(null, first.address, first.family);
    });
  };
}

/** An error and what caused it, such as `fetch failed` and ENOTFOUND for a name that does not resolve. */
export function withCause(error: unknown): string {
  const cause =
    error instanceof Error
      ? (error.cause as { code?: unknown; message?: unknown } | undefined)
      : undefined;
  const reason = cause?.code ?? cause?.message;
  const text = error instanceof Error ? error.message : String(error);
  return reason === undefined ? text : `${text} (${String(reason)})`;
}
