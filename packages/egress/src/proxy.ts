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
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { EGRESS_HOSTNAME, type Logger, type ModelProvider, type UsageMeter } from "@nightmill/sdk";
import { hostAllowed, isPublicAddress, normalizeHost, plainAddress } from "./policy.js";
import type { RegisteredRun, Registry } from "./registry.js";

export interface EgressProxyOptions {
  registry: Registry;
  /** Model providers by name, such as `anthropic`. */
  providers: ReadonlyMap<string, ModelProvider>;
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
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "cookie"]);

const MODEL_PATH = /^\/model\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/;

interface Entry {
  runId: string | undefined;
  kind: "tunnel" | "model";
  target: string;
  started: number;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * The only way out of a run. It does two things, for registered runs only:
 *
 * - `CONNECT host:443`: a TLS tunnel to an allowed host. The proxy resolves the
 *   name and refuses private addresses. It cannot read the traffic.
 * - `/model/<provider>/...`: forwards to the provider's API and adds the
 *   credential, replacing whatever the run sent.
 *
 * Everything else is refused, plain HTTP to the internet included. Every
 * decision is logged without credentials.
 */
export class EgressProxy {
  readonly #registry: Registry;
  readonly #providers: ReadonlyMap<string, ModelProvider>;
  readonly #logger: Logger;
  readonly #ports: readonly number[];
  readonly #idleMs: number;
  readonly #maxConnections: number;
  readonly #lookup: (host: string) => Promise<string[]>;
  readonly #addressAllowed: (address: string) => boolean;
  readonly #server: Server;
  /** Own agents: a proxy configured in the environment must never apply here. */
  readonly #agents = {
    http: new HttpAgent({ keepAlive: true }),
    https: new HttpsAgent({ keepAlive: true }),
  };

  constructor(options: EgressProxyOptions) {
    this.#registry = options.registry;
    this.#providers = options.providers;
    this.#logger = options.logger ?? silent;
    this.#ports = options.ports ?? [443];
    this.#idleMs = (options.idleTimeoutSeconds ?? 600) * 1000;
    this.#maxConnections = options.maxConnectionsPerRun ?? 64;
    this.#lookup =
      options.lookup ??
      (async (host) => (await dnsLookup(host, { all: true })).map((entry) => entry.address));
    this.#addressAllowed = options.addressAllowed ?? isPublicAddress;
    this.#server = createServer({ headersTimeout: 30_000, requestTimeout: 0 });
    this.#server.on("connect", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.#tunnel(request, socket as Socket, head).catch((error: unknown) => {
        this.#logger.error("tunnel failed", { error: String(error) });
        socket.destroy();
      });
    });
    this.#server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      void this.#model(request, response).catch((error: unknown) => {
        this.#logger.error("model request failed", { error: String(error) });
        response.destroy();
      });
    });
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
    this.#agents.http.destroy();
    this.#agents.https.destroy();
    await closed;
  }

  #runOf(socket: Socket): RegisteredRun | undefined {
    return this.#registry.byAddress(plainAddress(socket.localAddress));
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

  async #model(request: IncomingMessage, response: ServerResponse): Promise<void> {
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

    const match = MODEL_PATH.exec(path);
    if (match === null) return refuse(404, "use /model/<provider>/...");
    const name = match[1] as string;
    const rest = match[2] ?? "/";
    const query = match[3] ?? "";
    const provider = this.#providers.get(name);
    if (provider === undefined || !run.registration.models.includes(name)) {
      return refuse(403, `the run may not use the model provider ${name}`);
    }
    if (rest.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      return refuse(400, "dot segments are not allowed");
    }

    const upstream = new URL(provider.upstream);
    const target = new URL(`${upstream.pathname.replace(/\/+$/, "")}${rest}${query}`, upstream);
    const headers = forwardHeaders(request.headers);
    let credential: Awaited<ReturnType<ModelProvider["credential"]>>;
    try {
      credential = await provider.credential();
    } catch (error) {
      this.#logger.error("model credential unavailable", { provider: name, error: String(error) });
      return refuse(502, `no credential for the model provider ${name}`);
    }
    for (const [header, value] of Object.entries(provider.authHeaders(credential))) {
      headers[header.toLowerCase()] = value.reveal();
    }

    // Only a plain answer can be read along.
    if (provider.meter !== undefined) headers["accept-encoding"] = "identity";

    const secure = target.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;
    let bytesSent = 0;
    let bytesReceived = 0;
    let status = 0;
    let meter: UsageMeter | undefined;
    const outgoing = send(target, {
      method: request.method,
      headers,
      agent: secure ? this.#agents.https : this.#agents.http,
    });
    outgoing.on("response", (answer) => {
      status = answer.statusCode ?? 502;
      response.writeHead(status, responseHeaders(answer.headers));
      if (status >= 200 && status < 300) {
        meter = provider.meter?.(answer.headers["content-type"] ?? "");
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
    request.on("data", (chunk: Buffer) => {
      bytesSent += chunk.length;
    });
    request.pipe(outgoing);
    response.on("close", () => {
      if (!response.writableFinished) outgoing.destroy();
      if (meter !== undefined) run.settle(meter);
      if (status === 0) return;
      run.summary.bytesSent += bytesSent;
      run.summary.bytesReceived += bytesReceived;
      this.#log(entry, { decision: "allowed", provider: name, status, bytesSent, bytesReceived });
    });
  }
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
