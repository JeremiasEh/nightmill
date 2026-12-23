import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { Secret } from "@nightmill/sdk";

/**
 * A bucket of any S3-compatible storage, with the few requests that copies of
 * backups need. Requests are signed with AWS Signature Version 4, which they
 * all accept.
 */
export interface S3Location {
  /** Such as `https://s3.eu-central-1.amazonaws.com`, without a path. */
  endpoint: string;
  /** `us-east-1` where the storage has no regions; some want `auto`. */
  region: string;
  bucket: string;
  /** `https://<endpoint>/<bucket>/` instead of `https://<bucket>.<endpoint>/`. */
  pathStyle: boolean;
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: Secret;
}

/** What an object is made of, as often as it is read. */
export interface ObjectSource {
  bytes: number;
  open(): AsyncIterable<Buffer | string> | Iterable<Buffer | string>;
}

export interface S3Object {
  key: string;
  bytes: number;
}

/** What the storage answered, or that it could not be reached. */
export class S3Error extends Error {
  constructor(
    message: string,
    /** The HTTP status; 0 if there was no answer. */
    readonly status: number,
    /** S3's error code, such as `AccessDenied`. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Larger objects need multipart uploads; backups of nightmill are far smaller. */
export const MAX_OBJECT_BYTES = 5 * 1024 ** 3;
const EMPTY_SHA256 = createHash("sha256").digest("hex");

/** Enough for 100 MB at 3 Mbit/s. */
export const GET_MS = 300_000;

export class S3Bucket {
  readonly #location: S3Location;
  readonly #credentials: S3Credentials;
  readonly #fetch: typeof fetch;

  constructor(location: S3Location, credentials: S3Credentials, fetchImpl: typeof fetch = fetch) {
    this.#location = location;
    this.#credentials = credentials;
    this.#fetch = fetchImpl;
  }

  /** The objects whose keys start with `prefix`. */
  async list(prefix: string): Promise<S3Object[]> {
    const objects: S3Object[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = { "list-type": "2", prefix };
      if (token !== undefined) query["continuation-token"] = token;
      const response = await this.#send("GET", "", query);
      const xml = await response.text();
      for (const [, contents] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = element(contents ?? "", "Key");
        const size = element(contents ?? "", "Size");
        if (key !== undefined) objects.push({ key, bytes: Number(size ?? 0) });
      }
      token =
        element(xml, "IsTruncated") === "true" ? element(xml, "NextContinuationToken") : undefined;
    } while (token !== undefined);
    return objects;
  }

  /** Uploads a file; an object of the same key is replaced. */
  async putFile(key: string, path: string, signal?: AbortSignal): Promise<void> {
    const { size } = await stat(path);
    await this.put(key, { bytes: size, open: () => createReadStream(path) }, signal);
  }

  /**
   * Uploads what `open` gives, which must be the same `bytes` each time: it is
   * read twice, to sign its hash, then to send it.
   */
  async put(key: string, source: ObjectSource, signal?: AbortSignal): Promise<void> {
    if (source.bytes > MAX_OBJECT_BYTES) {
      throw new S3Error(`${key} is larger than 5 GB, more than one upload may hold`, 0);
    }
    const hash = createHash("sha256");
    for await (const chunk of source.open()) hash.update(chunk as Buffer);
    const body = Readable.toWeb(Readable.from(source.open())) as ReadableStream<Uint8Array>;
    await this.#send(
      "PUT",
      key,
      {},
      { body, bytes: source.bytes, sha256: hash.digest("hex") },
      signal,
    );
  }

  async putText(key: string, text: string): Promise<void> {
    const bytes = Buffer.from(text);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await this.#send("PUT", key, {}, { body: bytes, bytes: bytes.length, sha256 });
  }

  /** An object's bytes; undefined if it is not there. */
  async get(key: string): Promise<Buffer | undefined> {
    try {
      const response = await this.#send("GET", key, {}, undefined, AbortSignal.timeout(GET_MS));
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof S3Error && error.status === 404) return undefined;
      throw error;
    }
  }

  /** Deletes an object; one that is not there is no error. */
  async delete(key: string): Promise<void> {
    await this.#send("DELETE", key, {});
  }

  async #send(
    method: string,
    key: string,
    query: Record<string, string>,
    payload?: { body: ReadableStream<Uint8Array> | Uint8Array; bytes: number; sha256: string },
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = objectUrl(this.#location, key, query);
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payload?.sha256 ?? EMPTY_SHA256,
      "x-amz-date": amzDate(new Date()),
    };
    if (payload !== undefined) headers["content-length"] = String(payload.bytes);
    headers.authorization = signature({
      method,
      url,
      headers,
      region: this.#location.region,
      credentials: this.#credentials,
    });
    const { host: _, ...sent } = headers;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers: sent,
        ...(payload === undefined ? {} : { body: payload.body, duplex: "half" }),
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(30_000),
      } as RequestInit);
    } catch (error) {
      const cause = (error as Error & { cause?: Error }).cause;
      throw new S3Error(`${url.host} cannot be reached: ${(cause ?? (error as Error)).message}`, 0);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const code = element(text, "Code");
      const message = element(text, "Message");
      throw new S3Error(
        `${url.host} answered ${response.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
        response.status,
        code,
      );
    }
    return response;
  }
}

export function objectUrl(
  location: S3Location,
  key: string,
  query: Record<string, string> = {},
): URL {
  const endpoint = new URL(location.endpoint);
  const path = key === "" ? "" : `/${encodePath(key)}`;
  const url = location.pathStyle
    ? new URL(`${endpoint.origin}/${encodeSegment(location.bucket)}${path || "/"}`)
    : new URL(`${endpoint.protocol}//${location.bucket}.${endpoint.host}${path || "/"}`);
  url.search = canonicalQuery(query);
  return url;
}

/** The `Authorization` header of AWS Signature Version 4, for all of `headers`. */
export function signature(request: {
  method: string;
  url: URL;
  headers: Record<string, string>;
  region: string;
  credentials: S3Credentials;
}): string {
  const { method, url, region, credentials } = request;
  const headers = Object.entries(request.headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signed = headers.map(([name]) => name).join(";");
  const time = request.headers["x-amz-date"] ?? "";
  const day = time.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const canonical = [
    method,
    url.pathname,
    canonicalQuery(Object.fromEntries(url.searchParams)),
    ...headers.map(([name, value]) => `${name}:${value}`),
    "",
    signed,
    request.headers["x-amz-content-sha256"] ?? EMPTY_SHA256,
  ].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    time,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  let key: Buffer = hmac(`AWS4${credentials.secretAccessKey.reveal()}`, day);
  for (const part of [region, "s3", "aws4_request"]) key = hmac(key, part);
  const value = createHmac("sha256", key).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${value}`;
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function amzDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

/** RFC 3986: all but the unreserved characters, as S3 expects. */
function encodeSegment(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePath(key: string): string {
  return key.split("/").map(encodeSegment).join("/");
}

function canonicalQuery(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([name, value]) => [encodeSegment(name), encodeSegment(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/** The text of the first `<name>` in a small XML answer. */
function element(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return match?.[1] === undefined ? undefined : unescapeXml(match[1]);
}

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity] ?? "";
  });
}
