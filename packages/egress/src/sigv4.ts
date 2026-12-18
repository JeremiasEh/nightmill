import { createHash, createHmac } from "node:crypto";

export interface AwsKeys {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986, as AWS wants it: everything but the unreserved characters encoded. */
function encode(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `2026-12-18T09:30:00.000Z` → `20261218T093000Z`. */
function amzDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

/**
 * Signs a request with AWS Signature Version 4, for any service but S3. It
 * signs only the host, the content type and the `x-amz-*` headers it sets, so
 * that other headers may change on the way without breaking the signature.
 * Returns the headers to send: the given ones, without any `authorization`,
 * and the signature's.
 */
export function signV4(
  request: { method: string; url: URL; headers: Record<string, string>; body: Buffer },
  keys: AwsKeys,
  scope: { region: string; service: string; date?: Date },
): Record<string, string> {
  const time = amzDate(scope.date ?? new Date());
  const day = time.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (name !== "authorization" && !name.startsWith("x-amz-")) headers[name] = value;
  }
  headers.host = request.url.host;
  headers["x-amz-date"] = time;
  headers["x-amz-content-sha256"] = sha256(request.body);
  if (keys.sessionToken !== undefined) headers["x-amz-security-token"] = keys.sessionToken;

  const signed = Object.keys(headers)
    .filter((name) => name === "host" || name === "content-type" || name.startsWith("x-amz-"))
    .sort();
  const canonicalHeaders = signed
    .map((name) => `${name}:${(headers[name] as string).trim().replace(/\s+/g, " ")}\n`)
    .join("");
  // The path as it is sent, already encoded, is encoded once more: so AWS wants it.
  const path = request.url.pathname.split("/").map(encode).join("/") || "/";
  const query = [...request.url.searchParams]
    .map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const canonical = [
    request.method.toUpperCase(),
    path,
    query,
    canonicalHeaders,
    signed.join(";"),
    headers["x-amz-content-sha256"],
  ].join("\n");

  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", time, credentialScope, sha256(canonical)].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${keys.secretAccessKey}`, day), scope.region), scope.service),
    "aws4_request",
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signed.join(";")}, Signature=${signature}`;
  return headers;
}
