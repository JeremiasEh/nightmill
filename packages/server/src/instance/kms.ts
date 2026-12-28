import { createHash, createHmac, createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import type { InstanceSecretsKey, InstanceVault } from "./config.js";

/**
 * Key services (KMS) that keep the key of nightmill's stored secrets: it is
 * on disk only wrapped, as `secrets_key.wrapped`, and only the service opens
 * it, once at each start. Without the cloud SDKs: their requests are few, and
 * each signs in the way the platform's workloads usually do.
 */
export interface KeyService {
  /** For messages: "AWS KMS" and the like. */
  readonly name: string;
  wrap(key: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

/** The file with the wrapped key, in the secrets directory. */
export const WRAPPED_KEY_FILE = "secrets_key.wrapped";

/** What every key service binds the key to, where it can. */
const PURPOSE = "nightmill secrets_key";

/** Where the platforms answer for the machine or pod; tests point them elsewhere. */
export interface MetadataEndpoints {
  aws: string;
  awsContainer: string;
  azure: string;
  gcp: string;
}

const METADATA: MetadataEndpoints = {
  aws: "http://169.254.169.254",
  awsContainer: "http://169.254.170.2",
  azure: "http://169.254.169.254",
  gcp: "http://metadata.google.internal",
};

export interface KeyServiceContext {
  secretsDirectory: string;
  env?: NodeJS.ProcessEnv;
  vault?: VaultClient;
  metadata?: Partial<MetadataEndpoints>;
  now?: () => number;
}

export class KeyServiceError extends Error {}

interface Answer {
  status: number;
  text: string;
}

/** One request; never follows redirects. `ca` for a private certificate authority. */
export function send(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; ca?: Buffer } = {},
): Promise<Answer> {
  const target = new URL(url);
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(
      target,
      {
        method: options.method ?? "GET",
        headers: {
          ...(options.body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(options.body)) }),
          ...options.headers,
        },
        timeout: 15_000,
        ...(options.ca && { ca: options.ca }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) request.destroy(new Error("answer too large"));
          else chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString() }),
        );
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("no answer within 15 seconds")));
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

/** What went wrong, without what was sent: only the service's own message, shortened. */
function failure(service: string, what: string, answer: Answer): KeyServiceError {
  let message = answer.text;
  try {
    const parsed = JSON.parse(answer.text) as Record<string, unknown>;
    const error = parsed.error as Record<string, unknown> | string | undefined;
    message = String(
      parsed.message ??
        parsed.Message ??
        (typeof error === "object" ? (error?.message ?? error?.code) : error) ??
        parsed.errors ??
        parsed.__type ??
        answer.text,
    );
  } catch {}
  return new KeyServiceError(
    `${service} refused to ${what} (${answer.status}): ${message.replace(/\s+/g, " ").slice(0, 300)}`,
  );
}

function json<T>(service: string, what: string, answer: Answer): T {
  if (answer.status < 200 || answer.status > 299) throw failure(service, what, answer);
  try {
    return JSON.parse(answer.text) as T;
  } catch {
    throw new KeyServiceError(`${service} answered something other than JSON to ${what}`);
  }
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const base64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

async function readTrimmed(file: string, what: string): Promise<string> {
  try {
    const text = (await readFile(file, "utf8")).trim();
    if (text !== "") return text;
  } catch {}
  throw new KeyServiceError(`${what} is missing: expected ${file}`);
}

// --- AWS KMS ---------------------------------------------------------------

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** Signature Version 4 for a POST with a JSON body: the headers to send. */
export function signAws(
  request: { url: string; body: string; headers: Record<string, string> },
  credentials: AwsCredentials,
  region: string,
  service: string,
  now: Date,
): Record<string, string> {
  const url = new URL(request.url);
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...request.headers,
    host: url.host,
    "x-amz-date": amzDate,
    ...(credentials.sessionToken && { "x-amz-security-token": credentials.sessionToken }),
  };
  const names = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort();
  const lower = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value.trim()]),
  );
  const canonical = [
    "POST",
    url.pathname || "/",
    url.search.slice(1),
    ...names.map((name) => `${name}:${lower[name]}`),
    "",
    names.join(";"),
    sha256(request.body),
  ].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region), service),
    "aws4_request",
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

const xmlValue = (xml: string, tag: string) =>
  new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

/**
 * The usual places, in the usual order: the environment, a container's
 * credentials (ECS, EKS Pod Identity), a web identity (EKS IRSA), the instance.
 */
export async function awsCredentials(
  region: string,
  env: NodeJS.ProcessEnv,
  metadata: MetadataEndpoints,
): Promise<AwsCredentials> {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      ...(env.AWS_SESSION_TOKEN && { sessionToken: env.AWS_SESSION_TOKEN }),
    };
  }
  const containerUrl =
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI ??
    (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI &&
      `${metadata.awsContainer}${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`);
  if (containerUrl) {
    const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
      ? await readTrimmed(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, "the container's token")
      : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const answer = await send(containerUrl, { headers: token ? { authorization: token } : {} });
    const body = json<{ AccessKeyId: string; SecretAccessKey: string; Token?: string }>(
      "AWS",
      "give the container's credentials",
      answer,
    );
    return {
      accessKeyId: body.AccessKeyId,
      secretAccessKey: body.SecretAccessKey,
      ...(body.Token && { sessionToken: body.Token }),
    };
  }
  if (env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN) {
    const token = await readTrimmed(env.AWS_WEB_IDENTITY_TOKEN_FILE, "the web identity token");
    const sts = env.NIGHTMILL_AWS_STS_ENDPOINT ?? `https://sts.${region}.amazonaws.com/`;
    const answer = await send(sts, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        Action: "AssumeRoleWithWebIdentity",
        Version: "2011-06-15",
        RoleArn: env.AWS_ROLE_ARN,
        RoleSessionName: "nightmill",
        WebIdentityToken: token,
      }),
    });
    if (answer.status !== 200) throw failure("AWS STS", "take the role", answer);
    const accessKeyId = xmlValue(answer.text, "AccessKeyId");
    const secretAccessKey = xmlValue(answer.text, "SecretAccessKey");
    const sessionToken = xmlValue(answer.text, "SessionToken");
    if (!accessKeyId || !secretAccessKey) {
      throw new KeyServiceError("AWS STS gave no credentials for the role");
    }
    return { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) };
  }
  // The instance's role, with IMDSv2.
  const session = await send(`${metadata.aws}/latest/api/token`, {
    method: "PUT",
    headers: { "x-aws-ec2-metadata-token-ttl-seconds": "300" },
  }).catch(() => undefined);
  if (session?.status !== 200) {
    throw new KeyServiceError(
      "no AWS credentials: none in the environment, for the container, a web identity or the instance",
    );
  }
  const headers = { "x-aws-ec2-metadata-token": session.text };
  const role = await send(`${metadata.aws}/latest/meta-data/iam/security-credentials/`, {
    headers,
  });
  const name = role.text.split("\n")[0]?.trim();
  if (role.status !== 200 || !name) throw new KeyServiceError("the instance has no AWS role");
  const body = json<{ AccessKeyId: string; SecretAccessKey: string; Token?: string }>(
    "AWS",
    "give the instance's credentials",
    await send(
      `${metadata.aws}/latest/meta-data/iam/security-credentials/${encodeURIComponent(name)}`,
      { headers },
    ),
  );
  return {
    accessKeyId: body.AccessKeyId,
    secretAccessKey: body.SecretAccessKey,
    ...(body.Token && { sessionToken: body.Token }),
  };
}

function awsKms(
  config: Extract<InstanceSecretsKey["kms"], { provider: "aws" }>,
  context: Required<Pick<KeyServiceContext, "now">> & {
    env: NodeJS.ProcessEnv;
    metadata: MetadataEndpoints;
  },
): KeyService {
  const region = config.key.split(":")[3] as string;
  const endpoint = config.endpoint ?? `https://kms.${region}.amazonaws.com/`;
  const call = async <T>(action: "Encrypt" | "Decrypt", body: object): Promise<T> => {
    const credentials = await awsCredentials(region, context.env, context.metadata);
    const text = JSON.stringify(body);
    const headers = signAws(
      {
        url: endpoint,
        body: text,
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": `TrentService.${action}`,
        },
      },
      credentials,
      region,
      "kms",
      new Date(context.now()),
    );
    return json<T>(
      "AWS KMS",
      action.toLowerCase(),
      await send(endpoint, { method: "POST", headers, body: text }),
    );
  };
  const encryptionContext = { purpose: PURPOSE };
  return {
    name: "AWS KMS",
    async wrap(key) {
      const { CiphertextBlob } = await call<{ CiphertextBlob: string }>("Encrypt", {
        KeyId: config.key,
        Plaintext: key.toString("base64"),
        EncryptionContext: encryptionContext,
      });
      return CiphertextBlob;
    },
    async unwrap(wrapped) {
      const { Plaintext } = await call<{ Plaintext: string }>("Decrypt", {
        KeyId: config.key,
        CiphertextBlob: wrapped,
        EncryptionContext: encryptionContext,
      });
      return Buffer.from(Plaintext, "base64");
    },
  };
}

// --- Azure Key Vault -------------------------------------------------------

/** A token for Key Vault: workload identity, a client secret, or the managed identity. */
export async function azureToken(
  env: NodeJS.ProcessEnv,
  metadata: MetadataEndpoints,
): Promise<string> {
  const scope = "https://vault.azure.net/.default";
  const tenant = env.AZURE_TENANT_ID;
  const client = env.AZURE_CLIENT_ID;
  if (tenant && client && (env.AZURE_FEDERATED_TOKEN_FILE || env.AZURE_CLIENT_SECRET)) {
    const authority = (env.AZURE_AUTHORITY_HOST ?? "https://login.microsoftonline.com/").replace(
      /\/?$/,
      "/",
    );
    const credential = env.AZURE_FEDERATED_TOKEN_FILE
      ? {
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: await readTrimmed(
            env.AZURE_FEDERATED_TOKEN_FILE,
            "the federated token",
          ),
        }
      : { client_secret: env.AZURE_CLIENT_SECRET as string };
    const body = json<{ access_token: string }>(
      "Microsoft Entra ID",
      "give a token",
      await send(`${authority}${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ client_id: client, scope, grant_type: "client_credentials", ...credential }),
      }),
    );
    return body.access_token;
  }
  const query = new URLSearchParams({
    "api-version": "2018-02-01",
    resource: "https://vault.azure.net",
    ...(client && { client_id: client }),
  });
  const answer = await send(`${metadata.azure}/metadata/identity/oauth2/token?${query}`, {
    headers: { metadata: "true" },
  }).catch(() => undefined);
  if (answer === undefined) {
    throw new KeyServiceError(
      "no Azure identity: no workload identity, client secret or managed identity",
    );
  }
  return json<{ access_token: string }>("Azure", "give the managed identity's token", answer)
    .access_token;
}

function azureKeyVault(
  config: Extract<InstanceSecretsKey["kms"], { provider: "azure" }>,
  context: { env: NodeJS.ProcessEnv; metadata: MetadataEndpoints },
): KeyService {
  const call = async (operation: "wrapkey" | "unwrapkey", value: string) => {
    const token = await azureToken(context.env, context.metadata);
    const { value: result } = json<{ value: string }>(
      "Azure Key Vault",
      operation === "wrapkey" ? "wrap the key" : "unwrap the key",
      await send(`${config.key}/${operation}?api-version=7.4`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ alg: "RSA-OAEP-256", value }),
      }),
    );
    return result;
  };
  return {
    name: "Azure Key Vault",
    wrap: async (key) => call("wrapkey", base64url(key)),
    unwrap: async (wrapped) => Buffer.from(await call("unwrapkey", wrapped), "base64url"),
  };
}

// --- Google Cloud KMS ------------------------------------------------------

/** A token for Cloud KMS: a service account's key file, else the metadata server (GKE, GCE). */
export async function gcpToken(
  env: NodeJS.ProcessEnv,
  metadata: MetadataEndpoints,
  now: () => number,
): Promise<string> {
  const file = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (file) {
    const account = JSON.parse(await readTrimmed(file, "the Google credentials")) as {
      type?: string;
      client_email?: string;
      private_key?: string;
      token_uri?: string;
    };
    if (account.type !== "service_account" || !account.client_email || !account.private_key) {
      throw new KeyServiceError(
        "GOOGLE_APPLICATION_CREDENTIALS must be a service account's key; for workload identity, leave it unset",
      );
    }
    const tokenUri = account.token_uri ?? "https://oauth2.googleapis.com/token";
    const seconds = Math.floor(now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
      JSON.stringify({
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/cloudkms",
        aud: tokenUri,
        iat: seconds,
        exp: seconds + 600,
      }),
    )}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key);
    return json<{ access_token: string }>(
      "Google",
      "give a token",
      await send(tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${unsigned}.${base64url(signature)}`,
        }),
      }),
    ).access_token;
  }
  const answer = await send(
    `${metadata.gcp}/computeMetadata/v1/instance/service-accounts/default/token`,
    { headers: { "metadata-flavor": "Google" } },
  ).catch(() => undefined);
  if (answer === undefined) {
    throw new KeyServiceError("no Google identity: no service account key and no metadata server");
  }
  return json<{ access_token: string }>("Google", "give the workload's token", answer).access_token;
}

function gcpKms(
  config: Extract<InstanceSecretsKey["kms"], { provider: "gcp" }>,
  context: { env: NodeJS.ProcessEnv; metadata: MetadataEndpoints; now: () => number },
): KeyService {
  const endpoint = context.env.NIGHTMILL_GCP_KMS_ENDPOINT ?? "https://cloudkms.googleapis.com";
  const aad = Buffer.from(PURPOSE).toString("base64");
  const call = async <T>(operation: "encrypt" | "decrypt", body: object): Promise<T> => {
    const token = await gcpToken(context.env, context.metadata, context.now);
    return json<T>(
      "Google Cloud KMS",
      operation,
      await send(`${endpoint}/v1/${config.key}:${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  };
  return {
    name: "Google Cloud KMS",
    async wrap(key) {
      const { ciphertext } = await call<{ ciphertext: string }>("encrypt", {
        plaintext: key.toString("base64"),
        additionalAuthenticatedData: aad,
      });
      return ciphertext;
    },
    async unwrap(wrapped) {
      const { plaintext } = await call<{ plaintext: string }>("decrypt", {
        ciphertext: wrapped,
        additionalAuthenticatedData: aad,
      });
      return Buffer.from(plaintext, "base64");
    },
  };
}

// --- HashiCorp Vault -------------------------------------------------------

/** Vault's HTTP API, logged in as `vault.auth` says; the token is kept until shortly before it ends. */
export class VaultClient {
  readonly #config: InstanceVault;
  readonly #secretsDirectory: string;
  readonly #now: () => number;
  #token: { value: string; until: number } | undefined;
  #ca: Promise<Buffer | undefined> | undefined;

  constructor(config: InstanceVault, secretsDirectory: string, now: () => number = Date.now) {
    this.#config = config;
    this.#secretsDirectory = secretsDirectory;
    this.#now = now;
  }

  #caFile(): Promise<Buffer | undefined> {
    const file = this.#config.caFile;
    this.#ca ??= file === undefined ? Promise.resolve(undefined) : readFile(file);
    return this.#ca;
  }

  async #send(method: string, path: string, body?: object, token?: string): Promise<Answer> {
    const url = `${this.#config.address.replace(/\/$/, "")}/v1/${path}`;
    const ca = await this.#caFile();
    return send(url, {
      method,
      headers: {
        ...(token && { "x-vault-token": token }),
        ...(this.#config.namespace && { "x-vault-namespace": this.#config.namespace }),
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
      ...(ca && { ca }),
    });
  }

  async #login(): Promise<string> {
    if (this.#token && this.#token.until > this.#now()) return this.#token.value;
    const { auth } = this.#config;
    if (auth.method === "token") {
      const value = await readTrimmed(join(this.#secretsDirectory, "vault_token"), "vault_token");
      this.#token = { value, until: this.#now() + 60_000 };
      return value;
    }
    const body =
      auth.method === "kubernetes"
        ? { role: auth.role, jwt: await readTrimmed(auth.tokenFile, "the service account token") }
        : {
            role_id: await readTrimmed(
              join(this.#secretsDirectory, "vault_role_id"),
              "vault_role_id",
            ),
            secret_id: await readTrimmed(
              join(this.#secretsDirectory, "vault_secret_id"),
              "vault_secret_id",
            ),
          };
    const answer = json<{ auth?: { client_token?: string; lease_duration?: number } }>(
      "Vault",
      "log in",
      await this.#send("POST", `auth/${auth.mount}/login`, body),
    );
    const value = answer.auth?.client_token;
    if (!value) throw new KeyServiceError("Vault gave no token at the login");
    const seconds = answer.auth?.lease_duration ?? 300;
    this.#token = { value, until: this.#now() + Math.max(10, seconds * 0.8) * 1000 };
    return value;
  }

  /** A logged-in request; once more after a fresh login if the token was refused. */
  async call<T>(
    method: string,
    path: string,
    body: object | undefined,
    what: string,
  ): Promise<T | undefined> {
    let answer = await this.#send(method, path, body, await this.#login());
    if (answer.status === 403 && this.#config.auth.method !== "token") {
      this.#token = undefined;
      answer = await this.#send(method, path, body, await this.#login());
    }
    if (answer.status === 404) return undefined;
    return json<T>("Vault", what, answer);
  }

  /** The value of `<path>/<name>` in the KV version 2 engine; undefined if there is none. */
  async secret(name: string): Promise<string | undefined> {
    const settings = this.#config.secrets;
    if (settings === undefined) return undefined;
    const path = [settings.path, name].filter(Boolean).join("/");
    const answer = await this.call<{ data?: { data?: Record<string, unknown> } }>(
      "GET",
      `${settings.mount}/data/${path}`,
      undefined,
      `read ${name}`,
    );
    if (answer === undefined) return undefined;
    const value = answer.data?.data?.value;
    if (typeof value !== "string") {
      throw new KeyServiceError(`Vault's secret ${path} has no text \`value\``);
    }
    return value;
  }
}

function vaultTransit(
  config: Extract<InstanceSecretsKey["kms"], { provider: "vault" }>,
  vault: VaultClient,
): KeyService {
  const call = async (operation: "encrypt" | "decrypt", body: object) => {
    const answer = await vault.call<{ data?: { ciphertext?: string; plaintext?: string } }>(
      "POST",
      `${config.mount}/${operation}/${config.key}`,
      body,
      operation,
    );
    if (answer?.data === undefined) {
      throw new KeyServiceError(`Vault has no transit key ${config.key} at ${config.mount}`);
    }
    return answer.data;
  };
  return {
    name: "Vault transit",
    async wrap(key) {
      const { ciphertext } = await call("encrypt", { plaintext: key.toString("base64") });
      if (!ciphertext) throw new KeyServiceError("Vault gave no ciphertext");
      return ciphertext;
    },
    async unwrap(wrapped) {
      const { plaintext } = await call("decrypt", { ciphertext: wrapped });
      if (!plaintext) throw new KeyServiceError("Vault gave no plaintext");
      return Buffer.from(plaintext, "base64");
    },
  };
}

/** The key service `secretsKey.kms` names. */
export function keyService(config: InstanceSecretsKey, context: KeyServiceContext): KeyService {
  const env = context.env ?? process.env;
  const metadata = { ...METADATA, ...context.metadata };
  const now = context.now ?? Date.now;
  const { kms } = config;
  switch (kms.provider) {
    case "aws":
      return awsKms(kms, { env, metadata, now });
    case "azure":
      return azureKeyVault(kms, { env, metadata });
    case "gcp":
      return gcpKms(kms, { env, metadata, now });
    case "vault":
      if (context.vault === undefined)
        throw new KeyServiceError("the key is in Vault: set `vault`");
      return vaultTransit(kms, context.vault);
  }
}
