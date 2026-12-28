import { Readable } from "node:stream";
import type { Secret } from "@nightmill/sdk";
import { type CopyTarget, S3Target } from "./backup-copies.js";
import { COPY_KINDS, type CopyKind, type InstanceConfig } from "./config.js";
import { GET_MS, type ObjectSource, S3Bucket, S3Error } from "./s3.js";

export type CopiesSettings = NonNullable<InstanceConfig["backups"]["copies"]>;
/** Where to: one of the kinds of storage, as backups and recordings name it. */
export type StorageSettings = Pick<CopiesSettings, "s3" | "azure" | "webdav">;

/**
 * Copy targets besides S3: Azure Blob Storage and WebDAV. Like the S3 one,
 * they need only a few requests: write an object at once, list, delete.
 * Their errors are `S3Error`s, which say what the storage answered.
 */

/** Azure takes at most this much in one request. */
const AZURE_MAX_BYTES = 5000 * 1024 ** 2;
const AZURE_VERSION = "2023-11-03";
/** An hour is enough for 5 GB at 12 Mbit/s. */
const UPLOAD_MS = 3600_000;

export interface AzureLocation {
  /** Such as `https://acme.blob.core.windows.net`. */
  endpoint: string;
  container: string;
  /** Such as `nightmill/`; empty for the container's top. */
  prefix: string;
}

/** The object as a request body: bytes, whatever the source gives. */
function body(source: ObjectSource): ReadableStream<Uint8Array> {
  async function* bytes() {
    for await (const chunk of source.open()) {
      yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    }
  }
  return Readable.toWeb(Readable.from(bytes())) as ReadableStream<Uint8Array>;
}

/** The body of what a request fetched; undefined if it is not there. */
async function fetched(request: () => Promise<Response>): Promise<Buffer | undefined> {
  try {
    return Buffer.from(await (await request()).arrayBuffer());
  } catch (error) {
    if (error instanceof S3Error && error.status === 404) return undefined;
    throw error;
  }
}

function unescapeXml(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function send(
  fetcher: typeof fetch,
  url: URL,
  init: RequestInit & { duplex?: "half" },
  shown: string,
  describe: (text: string) => string = () => "",
): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      ...init,
    } as RequestInit);
  } catch (error) {
    const cause = (error as Error & { cause?: Error }).cause;
    throw new S3Error(`${shown} cannot be reached: ${(cause ?? (error as Error)).message}`, 0);
  }
  if (!response.ok && response.status !== 207) {
    const text = await response.text().catch(() => "");
    const detail = describe(text);
    throw new S3Error(`${shown} answered ${response.status}${detail}`, response.status);
  }
  return response;
}

/**
 * A container of Azure Blob Storage, reached with a shared access signature
 * (SAS) for the container that may read, write, delete and list.
 */
export class AzureBlobTarget implements CopyTarget {
  readonly where: string;
  readonly #location: AzureLocation;
  readonly #sas: Secret;
  readonly #fetch: typeof fetch;

  constructor(location: AzureLocation, sas: Secret, fetcher: typeof fetch = fetch) {
    this.#location = location;
    this.#sas = sas;
    this.#fetch = fetcher;
    this.where = `${location.endpoint}/${location.container}/${location.prefix}`;
  }

  #url(name: string | undefined, query: Record<string, string> = {}): URL {
    const { endpoint, container, prefix } = this.#location;
    const path =
      name === undefined ? "" : `/${(prefix + name).split("/").map(encodeURIComponent).join("/")}`;
    const url = new URL(`${endpoint}/${encodeURIComponent(container)}${path}`);
    // The signature first, as Azure gives it, then what this request asks.
    url.search = this.#sas.reveal().replace(/^\?/, "");
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url;
  }

  async #send(url: URL, init: RequestInit & { duplex?: "half" }): Promise<Response> {
    return send(
      this.#fetch,
      url,
      { ...init, headers: { "x-ms-version": AZURE_VERSION, ...(init.headers as object) } },
      url.host,
      (text) => {
        const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
        const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1]?.split("\n")[0];
        return `${code ? ` ${code}` : ""}${message ? `: ${unescapeXml(message)}` : ""}`;
      },
    );
  }

  async list(): Promise<string[]> {
    const { prefix } = this.#location;
    const names: string[] = [];
    let marker = "";
    for (let page = 0; page < 100; page++) {
      const response = await this.#send(
        this.#url(undefined, {
          restype: "container",
          comp: "list",
          prefix,
          ...(marker ? { marker } : {}),
        }),
        { method: "GET" },
      );
      const text = await response.text();
      for (const [, name] of text.matchAll(/<Blob>\s*<Name>([^<]*)<\/Name>/g)) {
        const full = unescapeXml(name as string);
        if (full.startsWith(prefix)) names.push(full.slice(prefix.length));
      }
      marker = unescapeXml(/<NextMarker>([^<]*)<\/NextMarker>/.exec(text)?.[1] ?? "");
      if (!marker) break;
    }
    return names.filter((name) => !name.includes("/"));
  }

  async put(name: string, source: ObjectSource): Promise<void> {
    if (source.bytes > AZURE_MAX_BYTES) {
      throw new S3Error(`${name} is larger than 5000 MiB, more than one request to Azure holds`, 0);
    }
    await this.#send(this.#url(name), {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob", "content-length": String(source.bytes) },
      body: body(source),
      duplex: "half",
      signal: AbortSignal.timeout(UPLOAD_MS),
    });
  }

  async get(name: string): Promise<Buffer | undefined> {
    return fetched(() =>
      this.#send(this.#url(name), { method: "GET", signal: AbortSignal.timeout(GET_MS) }),
    );
  }

  async delete(name: string): Promise<void> {
    await this.#send(this.#url(name), { method: "DELETE" });
  }

  async check(): Promise<void> {
    const text = "nightmill checks that it may write here\n";
    await this.put(".nightmill-check", { bytes: Buffer.byteLength(text), open: () => [text] });
    await this.list();
    await this.delete(".nightmill-check");
  }
}

export interface WebDavLocation {
  /** The folder, such as `https://cloud.example.com/remote.php/dav/files/nightmill/backups/`. */
  url: string;
  user: string;
}

/** A folder on a WebDAV server, such as Nextcloud, ownCloud, a Synology or a storage box. */
export class WebDavTarget implements CopyTarget {
  readonly where: string;
  readonly #folder: URL;
  readonly #authorization: () => string;
  readonly #fetch: typeof fetch;

  constructor(location: WebDavLocation, password: Secret, fetcher: typeof fetch = fetch) {
    this.#folder = new URL(location.url.endsWith("/") ? location.url : `${location.url}/`);
    this.where = this.#folder.href;
    this.#authorization = () =>
      `Basic ${Buffer.from(`${location.user}:${password.reveal()}`).toString("base64")}`;
    this.#fetch = fetcher;
  }

  #send(url: URL, init: RequestInit & { duplex?: "half" }): Promise<Response> {
    return send(
      this.#fetch,
      url,
      { ...init, headers: { authorization: this.#authorization(), ...(init.headers as object) } },
      url.host,
    );
  }

  #url(name: string): URL {
    return new URL(encodeURIComponent(name), this.#folder);
  }

  async list(): Promise<string[]> {
    const response = await this.#send(this.#folder, {
      method: "PROPFIND",
      headers: { depth: "1", "content-type": "application/xml" },
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>',
    });
    const text = await response.text();
    const names: string[] = [];
    // Each entry's address; the folder itself is one of them.
    for (const [, href] of text.matchAll(/<(?:[\w-]+:)?href>([^<]*)<\/(?:[\w-]+:)?href>/g)) {
      let path: string;
      try {
        path = decodeURIComponent(new URL(unescapeXml(href as string), this.#folder).pathname);
      } catch {
        continue;
      }
      const folder = decodeURIComponent(this.#folder.pathname);
      if (!path.startsWith(folder)) continue;
      const name = path.slice(folder.length);
      if (name && !name.includes("/")) names.push(name);
    }
    return names;
  }

  async put(name: string, source: ObjectSource): Promise<void> {
    await this.#send(this.#url(name), {
      method: "PUT",
      headers: {
        "content-length": String(source.bytes),
        "content-type": "application/octet-stream",
      },
      body: body(source),
      duplex: "half",
      signal: AbortSignal.timeout(UPLOAD_MS),
    });
  }

  async get(name: string): Promise<Buffer | undefined> {
    return fetched(() =>
      this.#send(this.#url(name), { method: "GET", signal: AbortSignal.timeout(GET_MS) }),
    );
  }

  async delete(name: string): Promise<void> {
    await this.#send(this.#url(name), { method: "DELETE" });
  }

  async check(): Promise<void> {
    // The folder, if it is not there yet; 405 says it is.
    try {
      await this.#send(this.#folder, { method: "MKCOL" });
    } catch (error) {
      if (!(error instanceof S3Error && error.status === 405)) throw error;
    }
    const text = "nightmill checks that it may write here\n";
    await this.put(".nightmill-check", { bytes: Buffer.byteLength(text), open: () => [text] });
    await this.list();
    await this.delete(".nightmill-check");
  }
}

/** The secrets each kind of target needs, by their short name: stored as `<kind>_<name>`. */
export const COPY_SECRETS = {
  s3: ["access_key_id", "secret_access_key"],
  azure: ["sas_token"],
  webdav: ["password"],
} as const satisfies Record<CopyKind, readonly string[]>;

/** Which kind of target the settings are for. */
export function copyKind(copies: StorageSettings): CopyKind {
  return COPY_KINDS.find((kind) => copies[kind] !== undefined) ?? "s3";
}

/** For people, before the target exists: such as `s3://bucket/nightmill/`. */
export function copyWhere(copies: StorageSettings): string {
  if (copies.azure !== undefined)
    return `${azureEndpoint(copies.azure)}/${copies.azure.container}/${copies.azure.prefix}`;
  if (copies.webdav !== undefined) return copies.webdav.url;
  return `s3://${copies.s3?.bucket}/${copies.s3?.prefix}`;
}

function azureEndpoint(azure: NonNullable<CopiesSettings["azure"]>): string {
  return (azure.endpoint ?? `https://${azure.account}.blob.core.windows.net`).replace(/\/+$/, "");
}

/** The target the settings describe, with its secrets by their short names. */
export function copyTarget(copies: StorageSettings, secrets: Record<string, Secret>): CopyTarget {
  const need = (name: string): Secret => {
    const secret = secrets[name];
    if (secret === undefined) throw new Error(`the secret ${copyKind(copies)}_${name} is missing`);
    return secret;
  };
  if (copies.azure !== undefined) {
    const { container, prefix } = copies.azure;
    return new AzureBlobTarget(
      { endpoint: azureEndpoint(copies.azure), container, prefix },
      need("sas_token"),
    );
  }
  if (copies.webdav !== undefined) return new WebDavTarget(copies.webdav, need("password"));
  const s3 = copies.s3 as NonNullable<CopiesSettings["s3"]>;
  const credentials = {
    accessKeyId: need("access_key_id").reveal(),
    secretAccessKey: need("secret_access_key"),
  };
  return new S3Target(new S3Bucket(s3, credentials), s3, s3.prefix);
}

/**
 * The target of the settings for names that begin with `prefix`, such as one
 * kind of object in storage that is shared: listing it lists those only.
 */
export function prefixedTarget(
  copies: StorageSettings,
  secrets: Record<string, Secret>,
  prefix: string,
): CopyTarget {
  if (copies.s3 !== undefined) {
    return copyTarget({ s3: { ...copies.s3, prefix: copies.s3.prefix + prefix } }, secrets);
  }
  if (copies.azure !== undefined) {
    return copyTarget(
      { azure: { ...copies.azure, prefix: copies.azure.prefix + prefix } },
      secrets,
    );
  }
  const target = copyTarget(copies, secrets);
  return {
    where: `${target.where}${prefix}*`,
    list: async () =>
      (await target.list())
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length)),
    put: (name, source) => target.put(prefix + name, source),
    get: (name) => target.get(prefix + name),
    delete: (name) => target.delete(prefix + name),
    check: () => target.check(),
  };
}
