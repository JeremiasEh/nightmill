import { generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Secret } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InstanceConfig, type InstanceSecretsKey, type InstanceVault } from "./config.js";
import { KeyServiceError, keyService, signAws, VaultClient } from "./kms.js";
import { loadSecretsKey, pluginSecrets, type SecretStore } from "./secrets.js";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (request: Seen, response: ServerResponse) => void;

/** One fake for all services: the handler decides by path. */
describe("key services", () => {
  let server: Server;
  let base: string;
  let dir: string;
  let handler: Handler = (_request, response) => response.writeHead(404).end();
  const seen: Seen[] = [];
  const reply = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const one = {
          method: request.method ?? "",
          url: request.url ?? "",
          headers: request.headers,
          body: Buffer.concat(chunks).toString(),
        };
        seen.push(one);
        handler(one, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-kms-"));
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    seen.length = 0;
  });

  const key = randomBytes(32);
  const fail = {
    aws: "http://127.0.0.1:9",
    awsContainer: "http://127.0.0.1:9",
    azure: "http://127.0.0.1:9",
    gcp: "http://127.0.0.1:9",
  };

  it("signs AWS requests as Signature Version 4 does", () => {
    // The case post-x-www-form-urlencoded of AWS's Signature Version 4 test suite.
    const headers = signAws(
      {
        url: "https://example.amazonaws.com/",
        body: "Param1=value1",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      },
      { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      "us-east-1",
      "service",
      new Date("2015-08-30T12:36:00Z"),
    );
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });

  it("wraps and opens the key with AWS KMS, bound to its purpose, with the environment's credentials", async () => {
    const stored = new Map<string, string>();
    handler = (request, response) => {
      const body = JSON.parse(request.body) as Record<string, unknown>;
      expect(request.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIA1\/\d{8}\/eu-central-1\/kms\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/,
      );
      expect(body.EncryptionContext).toEqual({ purpose: "nightmill secrets_key" });
      if (request.headers["x-amz-target"] === "TrentService.Encrypt") {
        stored.set("blob", String(body.Plaintext));
        return reply(response, 200, { CiphertextBlob: "YmxvYg==" });
      }
      return reply(response, 200, { Plaintext: stored.get("blob") });
    };
    const config: InstanceSecretsKey = {
      kms: {
        provider: "aws",
        key: "arn:aws:kms:eu-central-1:123456789012:key/abc-123",
        endpoint: `${base}/`,
      },
    };
    const service = keyService(config, {
      secretsDirectory: dir,
      env: {
        AWS_ACCESS_KEY_ID: "AKIA1",
        AWS_SECRET_ACCESS_KEY: "s3cret",
        AWS_SESSION_TOKEN: "session",
      },
      metadata: fail,
    });
    const wrapped = await service.wrap(key);
    expect(wrapped).toBe("YmxvYg==");
    expect(await service.unwrap(wrapped)).toEqual(key);
    // Nothing of the credentials beyond the access key's id goes over the wire in the clear.
    expect(JSON.stringify(seen)).not.toContain("s3cret");
  });

  it("takes an EKS web identity's role for AWS", async () => {
    const tokenFile = path.join(dir, "aws-web-identity");
    await writeFile(tokenFile, "eyJ.web.identity\n");
    handler = (request, response) => {
      if (request.body.includes("AssumeRoleWithWebIdentity")) {
        expect(new URLSearchParams(request.body).get("WebIdentityToken")).toBe("eyJ.web.identity");
        response
          .writeHead(200)
          .end(
            "<AssumeRoleWithWebIdentityResponse><Credentials><AccessKeyId>ASIA2</AccessKeyId><SecretAccessKey>temp</SecretAccessKey><SessionToken>tok</SessionToken></Credentials></AssumeRoleWithWebIdentityResponse>",
          );
        return;
      }
      expect(request.headers.authorization).toContain("Credential=ASIA2/");
      expect(request.headers["x-amz-security-token"]).toBe("tok");
      reply(response, 200, { Plaintext: key.toString("base64") });
    };
    const service = keyService(
      {
        kms: {
          provider: "aws",
          key: "arn:aws:kms:us-east-1:123456789012:alias/nightmill",
          endpoint: `${base}/`,
        },
      },
      {
        secretsDirectory: dir,
        env: {
          AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
          AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/nightmill",
          NIGHTMILL_AWS_STS_ENDPOINT: `${base}/sts`,
        },
        metadata: fail,
      },
    );
    expect(await service.unwrap("YmxvYg==")).toEqual(key);
  });

  it("says why, without what it sent, when AWS refuses", async () => {
    handler = (_request, response) =>
      reply(response, 400, {
        __type: "AccessDeniedException",
        message: "not allowed to kms:Decrypt",
      });
    const service = keyService(
      {
        kms: {
          provider: "aws",
          key: "arn:aws:kms:us-east-1:123456789012:key/k",
          endpoint: `${base}/`,
        },
      },
      {
        secretsDirectory: dir,
        env: { AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "B" },
        metadata: fail,
      },
    );
    const error = await service.unwrap("blob").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KeyServiceError);
    expect(String(error)).toContain("AWS KMS refused to decrypt (400): not allowed to kms:Decrypt");
    // No credentials at all: it says where it looked.
    const none = keyService(
      {
        kms: {
          provider: "aws",
          key: "arn:aws:kms:us-east-1:123456789012:key/k",
          endpoint: `${base}/`,
        },
      },
      { secretsDirectory: dir, env: {}, metadata: fail },
    );
    await expect(none.unwrap("blob")).rejects.toThrow("no AWS credentials");
  });

  it("wraps with an RSA key of Azure Key Vault, with a workload identity", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const tokenFile = path.join(dir, "azure-token");
    await writeFile(tokenFile, "federated-jwt");
    handler = (request, response) => {
      if (request.url === "/tenant-1/oauth2/v2.0/token") {
        const form = new URLSearchParams(request.body);
        expect(form.get("client_assertion")).toBe("federated-jwt");
        expect(form.get("scope")).toBe("https://vault.azure.net/.default");
        return reply(response, 200, { access_token: "aad-token" });
      }
      expect(request.headers.authorization).toBe("Bearer aad-token");
      const body = JSON.parse(request.body) as { alg: string; value: string };
      expect(body.alg).toBe("RSA-OAEP-256");
      const value = Buffer.from(body.value, "base64url");
      const options = { key: privateKey, oaepHash: "sha256" };
      if (request.url === "/keys/nightmill/abc123/wrapkey?api-version=7.4") {
        return reply(response, 200, {
          value: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, value).toString("base64url"),
        });
      }
      return reply(response, 200, { value: privateDecrypt(options, value).toString("base64url") });
    };
    const service = keyService(
      { kms: { provider: "azure", key: `${base}/keys/nightmill/abc123` } },
      {
        secretsDirectory: dir,
        env: {
          AZURE_TENANT_ID: "tenant-1",
          AZURE_CLIENT_ID: "client-1",
          AZURE_FEDERATED_TOKEN_FILE: tokenFile,
          AZURE_AUTHORITY_HOST: base,
        },
        metadata: fail,
      },
    );
    expect(await service.unwrap(await service.wrap(key))).toEqual(key);
  });

  it("wraps with Google Cloud KMS, as the metadata server's workload, bound to its purpose", async () => {
    handler = (request, response) => {
      if (request.url.startsWith("/computeMetadata/")) {
        expect(request.headers["metadata-flavor"]).toBe("Google");
        return reply(response, 200, { access_token: "ya29.token" });
      }
      expect(request.headers.authorization).toBe("Bearer ya29.token");
      const body = JSON.parse(request.body) as Record<string, string>;
      expect(Buffer.from(String(body.additionalAuthenticatedData), "base64").toString()).toBe(
        "nightmill secrets_key",
      );
      if (request.url.endsWith(":encrypt")) {
        return reply(response, 200, {
          ciphertext: Buffer.from(String(body.plaintext)).toString("base64"),
        });
      }
      return reply(response, 200, {
        plaintext: Buffer.from(String(body.ciphertext), "base64").toString(),
      });
    };
    const name = "projects/acme/locations/europe-west3/keyRings/nightmill/cryptoKeys/secrets";
    const service = keyService(
      { kms: { provider: "gcp", key: name } },
      {
        secretsDirectory: dir,
        env: { NIGHTMILL_GCP_KMS_ENDPOINT: base },
        metadata: { ...fail, gcp: base },
      },
    );
    expect(await service.unwrap(await service.wrap(key))).toEqual(key);
    expect(seen.some(({ url }) => url === `/v1/${name}:encrypt`)).toBe(true);
  });

  describe("Vault", () => {
    const vaultConfig = (auth: InstanceVault["auth"]): InstanceVault => ({
      address: base,
      namespace: "team-a",
      auth,
      secrets: { mount: "secret", path: "nightmill" },
    });

    it("logs in with the pod's service account, wraps with transit, and reads plugin secrets", async () => {
      const jwtFile = path.join(dir, "sa-token");
      await writeFile(jwtFile, "sa.jwt");
      const logins: string[] = [];
      handler = (request, response) => {
        expect(request.headers["x-vault-namespace"]).toBe("team-a");
        if (request.url === "/v1/auth/kubernetes/login") {
          logins.push(request.body);
          return reply(response, 200, { auth: { client_token: "hvs.1", lease_duration: 3600 } });
        }
        expect(request.headers["x-vault-token"]).toBe("hvs.1");
        if (request.url === "/v1/transit/encrypt/nightmill") {
          const { plaintext } = JSON.parse(request.body) as { plaintext: string };
          return reply(response, 200, { data: { ciphertext: `vault:v1:${plaintext}` } });
        }
        if (request.url === "/v1/transit/decrypt/nightmill") {
          const { ciphertext } = JSON.parse(request.body) as { ciphertext: string };
          return reply(response, 200, {
            data: { plaintext: ciphertext.slice("vault:v1:".length) },
          });
        }
        if (request.url === "/v1/secret/data/nightmill/github_private_key") {
          return reply(response, 200, { data: { data: { value: "-----BEGIN KEY-----" } } });
        }
        return reply(response, 404, { errors: [] });
      };
      const vault = new VaultClient(
        vaultConfig({
          method: "kubernetes",
          role: "nightmill",
          mount: "kubernetes",
          tokenFile: jwtFile,
        }),
        dir,
      );
      const service = keyService(
        { kms: { provider: "vault", key: "nightmill", mount: "transit" } },
        { secretsDirectory: dir, vault },
      );
      const wrapped = await service.wrap(key);
      expect(wrapped.startsWith("vault:v1:")).toBe(true);
      expect(await service.unwrap(wrapped)).toEqual(key);
      expect(await vault.secret("github_private_key")).toBe("-----BEGIN KEY-----");
      expect(await vault.secret("jira_token")).toBeUndefined();
      // One login for all of it, with the pod's token.
      expect(logins).toEqual([JSON.stringify({ role: "nightmill", jwt: "sa.jwt" })]);
    });

    it("logs in again when the token was refused, and uses AppRole's files", async () => {
      await writeFile(path.join(dir, "vault_role_id"), "role-1");
      await writeFile(path.join(dir, "vault_secret_id"), "secret-1");
      let tokens = 0;
      handler = (request, response) => {
        if (request.url === "/v1/auth/approle/login") {
          expect(JSON.parse(request.body)).toEqual({ role_id: "role-1", secret_id: "secret-1" });
          tokens++;
          return reply(response, 200, {
            auth: { client_token: `hvs.${tokens}`, lease_duration: 3600 },
          });
        }
        if (request.headers["x-vault-token"] === "hvs.1")
          return reply(response, 403, { errors: ["permission denied"] });
        return reply(response, 200, { data: { data: { value: "v" } } });
      };
      const vault = new VaultClient(vaultConfig({ method: "approle", mount: "approle" }), dir);
      expect(await vault.secret("linear_token")).toBe("v");
      expect(tokens).toBe(2);
    });
  });

  it("opens the wrapped key at start, and refuses a plain key that is another one", async () => {
    const secrets = await mkdtemp(path.join(dir, "secrets-"));
    handler = (request, response) => {
      const body = JSON.parse(request.body) as Record<string, string>;
      if (request.url === "/v1/auth/kubernetes/login") return reply(response, 404, {});
      reply(response, 200, {
        Plaintext: body.CiphertextBlob === "right" ? key.toString("base64") : "",
      });
    };
    const config = {
      secretsDirectory: secrets,
      secretsKey: {
        kms: {
          provider: "aws",
          key: "arn:aws:kms:us-east-1:123456789012:key/k",
          endpoint: `${base}/`,
        },
      } as InstanceSecretsKey,
    };
    const context = { env: { AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "B" }, metadata: fail };
    await expect(loadSecretsKey(config, { context })).rejects.toThrow(
      "secrets_key.wrapped is missing",
    );
    await writeFile(path.join(secrets, "secrets_key.wrapped"), "right\n");
    expect(await loadSecretsKey(config, { context })).toEqual(key);
    // Beside it, the same key in plain: it works, and asks to delete it.
    await writeFile(path.join(secrets, "secrets_key"), key.toString("hex"));
    const warnings: string[] = [];
    expect(
      await loadSecretsKey(config, { context, warn: (message) => warnings.push(message) }),
    ).toEqual(key);
    expect(warnings).toEqual(["secrets_key is still there beside secrets_key.wrapped: delete it"]);
    await writeFile(path.join(secrets, "secrets_key"), randomBytes(32).toString("hex"));
    await expect(loadSecretsKey(config, { context })).rejects.toThrow("different keys");
    // Something the key service opens, but no key of nightmill's.
    await rm(path.join(secrets, "secrets_key"));
    await writeFile(path.join(secrets, "secrets_key.wrapped"), "wrong");
    await expect(loadSecretsKey(config, { context })).rejects.toThrow("no key of nightmill's");
  });
});

describe("settings of key services and Vault", () => {
  const issues = (input: unknown) => {
    const result = InstanceConfig.safeParse(input);
    return result.success ? [] : result.error.issues.map(({ path }) => path.join("."));
  };

  it("takes each service's way to name a key, and Vault only over https", () => {
    const vault = { address: "https://vault.example.com" };
    expect(
      issues({
        secretsKey: {
          kms: { provider: "aws", key: "arn:aws:kms:eu-central-1:123456789012:key/1234abcd-12ab" },
        },
      }),
    ).toEqual([]);
    expect(issues({ secretsKey: { kms: { provider: "aws", key: "1234abcd" } } })).toEqual([
      "secretsKey.kms.key",
    ]);
    expect(
      issues({
        secretsKey: {
          kms: { provider: "azure", key: "https://acme.vault.azure.net/keys/nightmill/0123abcd" },
        },
      }),
    ).toEqual([]);
    expect(
      issues({
        secretsKey: {
          kms: { provider: "azure", key: "https://acme.vault.azure.net/keys/nightmill" },
        },
      }),
    ).toEqual(["secretsKey.kms.key"]);
    expect(
      issues({
        secretsKey: {
          kms: { provider: "gcp", key: "projects/p/locations/global/keyRings/r/cryptoKeys/k" },
        },
      }),
    ).toEqual([]);
    expect(issues({ secretsKey: { kms: { provider: "vault", key: "nightmill" } }, vault })).toEqual(
      [],
    );
    // Transit without Vault itself.
    expect(issues({ secretsKey: { kms: { provider: "vault", key: "nightmill" } } })).toEqual([
      "secretsKey.kms",
    ]);
    expect(issues({ vault: { address: "http://vault:8200" } })).toEqual(["vault.address"]);
    expect(issues({ vault: { address: "https://user:pw@vault.example.com" } })).toEqual([
      "vault.address",
    ]);
    expect(InstanceConfig.parse({ vault }).vault?.auth).toEqual({ method: "token" });
  });

  it("asks a file first, then Vault, then the stored secrets", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "nightmill-sources-"));
    try {
      const asked: string[] = [];
      const store = {
        fromVault: async (name: string) => {
          asked.push(`vault ${name}`);
          return name === "jira_token" ? new Secret("from-vault") : undefined;
        },
        get: async (name: string) => {
          asked.push(`stored ${name}`);
          return name === "jira_email" ? new Secret("from-store") : undefined;
        },
      } as unknown as SecretStore;
      await writeFile(path.join(dir, "jira_url"), "https://acme.atlassian.net\n");
      const secret = pluginSecrets(dir, "jira", store);
      expect((await secret("url")).reveal()).toBe("https://acme.atlassian.net");
      expect((await secret("token")).reveal()).toBe("from-vault");
      expect((await secret("email")).reveal()).toBe("from-store");
      await expect(secret("other")).rejects.toThrow("jira_other is not configured");
      expect(asked).toEqual([
        "vault jira_token",
        "vault jira_email",
        "stored jira_email",
        "vault jira_other",
        "stored jira_other",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
