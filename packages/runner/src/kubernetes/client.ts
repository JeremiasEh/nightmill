/**
 * The few calls of the Kubernetes API the runner makes, without a client
 * library: REST for pods, their logs, and `exec` over a WebSocket.
 */
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, request, WebSocket } from "undici";

/** What the runner reads of a pod. */
export interface Pod {
  metadata: {
    name: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    creationTimestamp?: string;
    deletionTimestamp?: string;
  };
  spec?: unknown;
  status?: PodStatus;
}

export interface ContainerState {
  waiting?: { reason?: string; message?: string };
  running?: { startedAt?: string };
  terminated?: { exitCode: number; reason?: string; message?: string };
}

export interface ContainerStatus {
  name: string;
  state?: ContainerState;
}

export interface PodStatus {
  phase?: string;
  podIP?: string;
  reason?: string;
  message?: string;
  conditions?: { type: string; status: string; reason?: string; message?: string }[];
  initContainerStatuses?: ContainerStatus[];
  containerStatuses?: ContainerStatus[];
}

export interface NetworkPolicy {
  spec?: {
    podSelector?: { matchLabels?: Record<string, string>; matchExpressions?: unknown[] };
    policyTypes?: string[];
    ingress?: unknown[];
    egress?: unknown[];
  };
}

export class KubernetesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "KubernetesError";
  }
}

export interface KubernetesConnection {
  /** The API server, such as `https://10.96.0.1:443`. */
  server: string;
  /** The cluster's CA, in PEM. */
  ca?: string | undefined;
  /** A bearer token, asked for each request. */
  token: () => Promise<string>;
}

export interface ExecIo {
  /** Sent to the command's stdin, which is then closed. */
  stdin?: Readable | Buffer;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Ends the command's connection; the command itself may go on. */
  signal?: AbortSignal;
}

/** The exec protocol in which stdin can be closed (Kubernetes 1.30 and later). */
const EXEC_PROTOCOL = "v5.channel.k8s.io";
const CHANNEL = { stdin: 0, stdout: 1, stderr: 2, error: 3, close: 255 } as const;
/** How much of stdin may wait in the socket before sending waits. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_FRAME = 1024 * 1024;

export class KubernetesClient {
  readonly #server: URL;
  readonly #dispatcher: Agent;
  readonly #token: () => Promise<string>;

  constructor(connection: KubernetesConnection) {
    this.#server = new URL(connection.server);
    this.#dispatcher = new Agent({
      connect: connection.ca === undefined ? {} : { ca: connection.ca },
      // Logs are followed as long as a run takes.
      bodyTimeout: 0,
      // The API server takes exec's WebSocket over HTTP/1.1 only.
      allowH2: false,
    });
    this.#token = connection.token;
  }

  /** From a server URL (or the cluster's own, inside a pod), a CA file and a token file. */
  static async fromFiles(options: {
    server?: string | undefined;
    caFile: string;
    tokenFile: string;
  }): Promise<KubernetesClient> {
    const server = options.server ?? inClusterServer();
    const ca = await readFile(options.caFile, "utf8");
    // Fails now rather than at the first run if the token is not there.
    await readFile(options.tokenFile, "utf8");
    return new KubernetesClient({
      server,
      ca,
      token: async () => (await readFile(options.tokenFile, "utf8")).trim(),
    });
  }

  async close(): Promise<void> {
    await this.#dispatcher.close();
  }

  createPod(namespace: string, pod: object): Promise<Pod> {
    return this.#json("POST", `/api/v1/namespaces/${namespace}/pods`, pod) as Promise<Pod>;
  }

  /**
   * Creates a Secret. The runner may create Secrets, never read, list or
   * change them: it makes one for a run's registry login, owned by the run's
   * pod, so that Kubernetes deletes it with the pod.
   */
  async createSecret(namespace: string, secret: object): Promise<void> {
    await this.#json("POST", `/api/v1/namespaces/${namespace}/secrets`, secret);
  }

  async getPod(namespace: string, name: string): Promise<Pod | undefined> {
    try {
      return (await this.#json("GET", `/api/v1/namespaces/${namespace}/pods/${name}`)) as Pod;
    } catch (error) {
      if (error instanceof KubernetesError && error.status === 404) return undefined;
      throw error;
    }
  }

  async listPods(namespace: string, labelSelector: string): Promise<Pod[]> {
    const query = new URLSearchParams({ labelSelector });
    const list = (await this.#json("GET", `/api/v1/namespaces/${namespace}/pods?${query}`)) as {
      items: Pod[];
    };
    return list.items;
  }

  /** Deletes a pod at once; one that is gone already is fine. */
  async deletePod(namespace: string, name: string): Promise<void> {
    try {
      await this.#json("DELETE", `/api/v1/namespaces/${namespace}/pods/${name}`, {
        gracePeriodSeconds: 0,
        propagationPolicy: "Background",
      });
    } catch (error) {
      if (error instanceof KubernetesError && error.status === 404) return;
      throw error;
    }
  }

  async listNetworkPolicies(namespace: string): Promise<NetworkPolicy[]> {
    const list = (await this.#json(
      "GET",
      `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`,
    )) as { items: NetworkPolicy[] };
    return list.items;
  }

  /** A container's output, stdout and stderr together; followed until the container ends. */
  async logs(
    namespace: string,
    pod: string,
    container: string,
    /** `sinceTime`: only what came from then on (RFC 3339). */
    options: { follow: boolean; sinceTime?: string },
  ): Promise<Readable> {
    const query = new URLSearchParams({ container, follow: String(options.follow) });
    if (options.sinceTime !== undefined) query.set("sinceTime", options.sinceTime);
    const response = await request(
      new URL(`/api/v1/namespaces/${namespace}/pods/${pod}/log?${query}`, this.#server),
      { method: "GET", headers: await this.#headers(), dispatcher: this.#dispatcher },
    );
    if (response.statusCode >= 300) {
      throw await this.#error(response.statusCode, await response.body.text());
    }
    return response.body;
  }

  /** Runs a command in a container and says how it exited. */
  async exec(
    namespace: string,
    pod: string,
    container: string,
    command: readonly string[],
    io: ExecIo = {},
  ): Promise<{ exitCode: number }> {
    const query = new URLSearchParams({ container, stdout: "true", stderr: "true" });
    if (io.stdin !== undefined) query.set("stdin", "true");
    for (const part of command) query.append("command", part);
    const url = new URL(`/api/v1/namespaces/${namespace}/pods/${pod}/exec?${query}`, this.#server);
    url.protocol = "wss:";
    const socket = new WebSocket(url, {
      protocols: [EXEC_PROTOCOL],
      dispatcher: this.#dispatcher,
      // No `accept: application/json`: the API server then refuses the upgrade.
      headers: { authorization: `Bearer ${await this.#token()}` },
    });
    socket.binaryType = "arraybuffer";

    let status = "";
    let refused: Promise<string> | undefined;
    const where = `${pod}/${container}`;
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener("message", (event) => {
        const frame = Buffer.from(event.data as ArrayBuffer);
        const payload = frame.subarray(1);
        if (frame[0] === CHANNEL.stdout) io.onStdout?.(payload);
        else if (frame[0] === CHANNEL.stderr) io.onStderr?.(payload);
        else if (frame[0] === CHANNEL.error) status += payload.toString("utf8");
      });
      // The WebSocket does not say why it failed: the same request without it does.
      socket.addEventListener("error", () => {
        refused ??= this.#refusal(url);
      });
      socket.addEventListener("close", () => resolve());
    });
    const failure = async () =>
      new Error(`exec in ${where} failed: ${refused ? await refused : "the connection closed"}`);
    const aborted = new Promise<never>((_, reject) => {
      const abort = () => {
        socket.close();
        reject(io.signal?.reason ?? new Error("aborted"));
      };
      if (io.signal?.aborted) abort();
      io.signal?.addEventListener("abort", abort, { once: true });
    });
    aborted.catch(() => {});
    try {
      await new Promise<void>((resolve, reject) => {
        aborted.catch(reject);
        socket.addEventListener("open", () => resolve(), { once: true });
        closed.then(() => failure().then(reject));
      });
      if (socket.protocol !== EXEC_PROTOCOL) {
        socket.close();
        throw new Error(
          `exec in ${where}: the API server does not speak ${EXEC_PROTOCOL} (Kubernetes 1.30 or later)`,
        );
      }
      if (io.stdin !== undefined) await Promise.race([this.#send(socket, io.stdin), aborted]);
      await Promise.race([closed, aborted]);
    } catch (error) {
      socket.close();
      throw error;
    }
    if (refused !== undefined && status === "") throw await failure();
    return { exitCode: exitCodeOf(status, where) };
  }

  async #send(socket: WebSocket, stdin: Readable | Buffer): Promise<void> {
    const chunks = Buffer.isBuffer(stdin) ? [stdin] : stdin;
    for await (const chunk of chunks) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      for (let offset = 0; offset < bytes.length; offset += MAX_FRAME) {
        while (socket.bufferedAmount > MAX_BUFFERED) {
          if (socket.readyState !== WebSocket.OPEN) throw new Error("exec: the connection closed");
          await sleep(5);
        }
        const piece = bytes.subarray(offset, offset + MAX_FRAME);
        socket.send(Buffer.concat([Buffer.from([CHANNEL.stdin]), piece]));
      }
    }
    socket.send(Buffer.from([CHANNEL.close, CHANNEL.stdin]));
  }

  /** Why the API server refuses a request, such as a missing right. */
  async #refusal(url: URL): Promise<string> {
    const plain = new URL(url);
    plain.protocol = "https:";
    try {
      const response = await request(plain, {
        method: "GET",
        headers: await this.#headers(),
        dispatcher: this.#dispatcher,
      });
      const text = await response.body.text();
      return response.statusCode >= 300
        ? (await this.#error(response.statusCode, text)).message
        : "the connection failed";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async #headers(): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.#token()}`, accept: "application/json" };
  }

  async #json(method: "GET" | "POST" | "DELETE", path: string, body?: object): Promise<unknown> {
    const response = await request(new URL(path, this.#server), {
      method,
      headers: {
        ...(await this.#headers()),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      dispatcher: this.#dispatcher,
    });
    const text = await response.body.text();
    if (response.statusCode >= 300) throw await this.#error(response.statusCode, text);
    return JSON.parse(text);
  }

  async #error(status: number, text: string): Promise<KubernetesError> {
    let message = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {}
    return new KubernetesError(status, `Kubernetes API ${status}: ${message}`);
  }
}

/** The API server as a pod sees it. */
export function inClusterServer(): string {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
  if (host === undefined) {
    throw new Error("not in a Kubernetes pod: set `kubernetes.server`");
  }
  return `https://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The exit code from the status the API server sends at the end of an exec. */
export function exitCodeOf(status: string, where: string): number {
  if (status === "") throw new Error(`exec in ${where}: ended without a status`);
  const parsed = JSON.parse(status) as {
    status?: string;
    message?: string;
    reason?: string;
    details?: { causes?: { reason?: string; message?: string }[] };
  };
  if (parsed.status === "Success") return 0;
  const code = parsed.details?.causes?.find((cause) => cause.reason === "ExitCode")?.message;
  if (parsed.reason === "NonZeroExitCode" && code !== undefined && /^\d+$/.test(code)) {
    return Number(code);
  }
  throw new Error(`exec in ${where}: ${parsed.message ?? "failed"}`);
}
