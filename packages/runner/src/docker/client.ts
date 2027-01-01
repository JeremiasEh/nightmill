/**
 * A small client for the Docker Engine API over its Unix socket, covering only
 * what the runner needs. Kept in-house to avoid a dependency with access to
 * the Docker socket.
 */
import { request } from "node:http";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Oldest Engine API version with everything the runner uses. */
const API_VERSION = "v1.44";

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DockerError";
  }
}

type Query = Record<string, string | number | boolean | undefined>;

interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Send raw bytes instead of JSON. */
  raw?: Buffer | Readable;
  /** Status codes that are not errors, besides 2xx. */
  accept?: number[];
  headers?: Record<string, string>;
}

export interface ContainerState {
  Running: boolean;
  ExitCode: number;
  OOMKilled: boolean;
  Error: string;
}

export class DockerClient {
  readonly #socketPath: string;

  constructor(socketPath = "/var/run/docker.sock") {
    this.#socketPath = socketPath;
  }

  async #request(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: Readable }> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) search.set(key, String(value));
    }
    const query = search.size > 0 ? `?${search}` : "";
    const payload =
      options.raw ??
      (options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body)));
    const headers: Record<string, string | number> = { ...options.headers };
    if (payload !== undefined) {
      headers["Content-Type"] = options.raw ? "application/x-tar" : "application/json";
      // A stream has no known length and is sent in chunks.
      if (Buffer.isBuffer(payload)) headers["Content-Length"] = payload.length;
    }
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(
        { socketPath: this.#socketPath, method, path: `/${API_VERSION}${path}${query}`, headers },
        resolve,
      );
      req.on("error", reject);
      if (payload === undefined || Buffer.isBuffer(payload)) req.end(payload);
      else {
        // Docker may answer, such as with an error, before it has read everything.
        pipeline(payload, req).catch(reject);
      }
    });
    const status = response.statusCode ?? 0;
    if ((status < 200 || status >= 300) && !(options.accept ?? []).includes(status)) {
      const text = await readAll(response).then((buffer) => buffer.toString("utf8"));
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {}
      throw new DockerError(status, `${method} ${path}: ${status} ${message.trim()}`);
    }
    return { status, body: response };
  }

  async #json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const { body } = await this.#request(method, path, options);
    const text = (await readAll(body)).toString("utf8");
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  async version(): Promise<{ ApiVersion: string; Version: string }> {
    return this.#json("GET", "/version");
  }

  async runtimes(): Promise<string[]> {
    const info = await this.#json<{ Runtimes?: Record<string, unknown> }>("GET", "/info");
    return Object.keys(info.Runtimes ?? {});
  }

  async createNetwork(body: unknown): Promise<string> {
    return (await this.#json<{ Id: string }>("POST", "/networks/create", { body })).Id;
  }

  async removeNetwork(id: string): Promise<void> {
    await this.#json("DELETE", `/networks/${encodeURIComponent(id)}`, { accept: [404] });
  }

  /** Connects a container to a network; returns its IPv4 address there. */
  async connectNetwork(network: string, container: string): Promise<string> {
    await this.#json("POST", `/networks/${encodeURIComponent(network)}/connect`, {
      body: { Container: container },
    });
    const details = await this.#json<{
      NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
    }>("GET", `/containers/${encodeURIComponent(container)}/json`);
    const address = details.NetworkSettings.Networks[network]?.IPAddress;
    if (!address) throw new DockerError(500, `${container} has no address on ${network}`);
    return address;
  }

  /** Does nothing if the network or the container is gone, or they are not connected. */
  async disconnectNetwork(network: string, container: string): Promise<void> {
    try {
      await this.#json("POST", `/networks/${encodeURIComponent(network)}/disconnect`, {
        body: { Container: container, Force: true },
        accept: [403, 404],
      });
    } catch (error) {
      // Some versions of Docker answer 500 here, so that only the text tells.
      if (!(error instanceof DockerError && /is not connected to/.test(error.message))) throw error;
    }
  }

  async listNetworks(label: string): Promise<{ Id: string; Labels: Record<string, string> }[]> {
    return this.#json("GET", "/networks", {
      query: { filters: JSON.stringify({ label: [label] }) },
    });
  }

  async createVolume(body: unknown): Promise<string> {
    return (await this.#json<{ Name: string }>("POST", "/volumes/create", { body })).Name;
  }

  async removeVolume(name: string): Promise<void> {
    await this.#json("DELETE", `/volumes/${encodeURIComponent(name)}`, {
      query: { force: true },
      accept: [404],
    });
  }

  async listVolumes(label: string): Promise<{ Name: string; Labels: Record<string, string> }[]> {
    const result = await this.#json<{
      Volumes: { Name: string; Labels: Record<string, string> }[] | null;
    }>("GET", "/volumes", { query: { filters: JSON.stringify({ label: [label] }) } });
    return result.Volumes ?? [];
  }

  async createContainer(name: string, body: unknown): Promise<string> {
    return (
      await this.#json<{ Id: string }>("POST", "/containers/create", { query: { name }, body })
    ).Id;
  }

  async startContainer(id: string): Promise<void> {
    await this.#json("POST", `/containers/${id}/start`, { accept: [304] });
  }

  async inspectContainer(id: string): Promise<{ State: ContainerState }> {
    return this.#json("GET", `/containers/${id}/json`);
  }

  /** Waits until the container stops and returns its exit code. */
  async waitContainer(id: string): Promise<number> {
    const result = await this.#json<{ StatusCode: number }>("POST", `/containers/${id}/wait`);
    return result.StatusCode;
  }

  async killContainer(id: string): Promise<void> {
    // 409: not running any more, which is what we wanted.
    await this.#json("POST", `/containers/${id}/kill`, { accept: [404, 409] });
  }

  async removeContainer(id: string): Promise<void> {
    await this.#json("DELETE", `/containers/${id}`, {
      query: { force: true, v: false },
      accept: [404],
    });
  }

  async listContainers(label: string): Promise<{ Id: string; Labels: Record<string, string> }[]> {
    return this.#json("GET", "/containers/json", {
      query: { all: true, filters: JSON.stringify({ label: [label] }) },
    });
  }

  /** Extracts a tar archive into `path` inside the container. */
  async putArchive(id: string, path: string, archive: Buffer | Readable): Promise<void> {
    await this.#json("PUT", `/containers/${id}/archive`, {
      query: { path, noOverwriteDirNonDir: true },
      raw: archive,
    });
  }

  /** A tar archive of `path` inside the container; `undefined` if it does not exist. */
  async getArchive(id: string, path: string, maxBytes: number): Promise<Buffer | undefined> {
    const { status, body } = await this.#request("GET", `/containers/${id}/archive`, {
      query: { path },
      accept: [404],
    });
    if (status === 404) {
      body.resume();
      return undefined;
    }
    return readAll(body, maxBytes);
  }

  /** The same as a stream, for archives too large for memory. */
  async streamArchive(id: string, path: string): Promise<Readable> {
    return (await this.#request("GET", `/containers/${id}/archive`, { query: { path } })).body;
  }

  /** The container's whole file system as a tar archive. */
  async exportContainer(id: string): Promise<Readable> {
    return (await this.#request("GET", `/containers/${id}/export`)).body;
  }

  /** Makes an image without a name of a file system in a tar archive; returns its id. */
  async importImage(archive: Readable): Promise<string> {
    const { body } = await this.#request("POST", "/images/create", {
      query: { fromSrc: "-" },
      raw: archive,
    });
    // The answer is a stream of JSON lines; problems after its start are in there, too.
    const lines = (await readAll(body)).toString("utf8").trim().split(/\r?\n/);
    let id: string | undefined;
    for (const line of lines) {
      const message = JSON.parse(line) as { status?: string; error?: string };
      if (message.error !== undefined) throw new DockerError(500, message.error);
      if (/^sha256:[0-9a-f]{64}$/.test(message.status ?? "")) id = message.status;
    }
    if (id === undefined) throw new DockerError(500, "Docker reported no image id");
    return id;
  }

  /** Makes an image of a container, with this name and configuration. */
  async commitContainer(
    id: string,
    name: { repo: string; tag: string },
    config: unknown,
  ): Promise<string> {
    return (
      await this.#json<{ Id: string }>("POST", "/commit", {
        query: { container: id, ...name },
        body: config,
      })
    ).Id;
  }

  async listImages(
    label: string,
  ): Promise<{ Id: string; Labels: Record<string, string> | null }[]> {
    return this.#json("GET", "/images/json", {
      query: { filters: JSON.stringify({ label: [label] }) },
    });
  }

  async inspectImage(
    id: string,
  ): Promise<{ Id: string; Size: number; Config: { Env?: string[] | null } }> {
    return this.#json("GET", `/images/${encodeURIComponent(id)}/json`);
  }

  async hasImage(id: string): Promise<boolean> {
    const path = `/images/${encodeURIComponent(id)}/json`;
    const { status, body } = await this.#request("GET", path, { accept: [404] });
    await readAll(body);
    return status !== 404;
  }

  /**
   * Pulls an image named by digest, such as a custom agent's, with the
   * daemon's network. `auth` is a login as `X-Registry-Auth` wants it, for a
   * private registry; Docker uses it for this pull only.
   */
  async pullImage(reference: string, auth?: string): Promise<void> {
    const at = reference.lastIndexOf("@");
    const { body } = await this.#request("POST", "/images/create", {
      query: { fromImage: reference.slice(0, at), tag: reference.slice(at + 1) },
      ...(auth !== undefined && { headers: { "X-Registry-Auth": auth } }),
    });
    // The answer is a stream of JSON lines; a failure after its start is in there.
    const lines = (await readAll(body)).toString("utf8").trim().split(/\r?\n/);
    for (const line of lines) {
      if (line === "") continue;
      const message = JSON.parse(line) as { error?: string };
      if (message.error !== undefined) throw new DockerError(500, message.error);
    }
  }

  /** Does nothing if the image is gone or in use. */
  async removeImage(id: string): Promise<void> {
    await this.#json("DELETE", `/images/${encodeURIComponent(id)}`, { accept: [404, 409] });
  }

  /** The container's multiplexed output, following until it stops. */
  async logs(id: string): Promise<Readable> {
    const { body } = await this.#request("GET", `/containers/${id}/logs`, {
      query: { follow: true, stdout: true, stderr: true },
    });
    return body;
  }
}

async function readAll(stream: Readable, maxBytes = 16 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
