import { createSign } from "node:crypto";
import { Secret } from "@nightmill/sdk";
import { z } from "zod";

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
/** A token is fetched again this long before it expires. */
const MARGIN_MS = 5 * 60 * 1000;

const ServiceAccount = z.object({
  type: z.literal("service_account"),
  client_email: z.string().min(3),
  private_key: z.string().includes("PRIVATE KEY"),
  private_key_id: z.string().optional(),
  token_uri: z.url({ protocol: /^https$/ }).default("https://oauth2.googleapis.com/token"),
});

const TokenAnswer = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/**
 * Access tokens of Google Cloud for a service account, from the key file
 * Google gives for it: a JWT signed with the account's key, exchanged at
 * `token_uri`. Each token is kept until shortly before it expires; a changed
 * key file takes effect with the next token.
 */
export class GoogleTokens {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #cached: { key: string; token: Secret; expiresAt: number } | undefined;
  #pending: { key: string; promise: Promise<{ token: Secret; expiresAt: number }> } | undefined;

  constructor(options: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  async token(keyFile: Secret): Promise<{ token: Secret; expiresAt: Date }> {
    const key = keyFile.reveal();
    const cached = this.#cached;
    if (cached?.key === key && cached.expiresAt - MARGIN_MS > this.#now()) {
      return { token: cached.token, expiresAt: new Date(cached.expiresAt) };
    }
    // Requests at the same time wait for one token.
    if (this.#pending?.key !== key) {
      const promise = this.#fetchToken(key).finally(() => {
        if (this.#pending?.promise === promise) this.#pending = undefined;
      });
      this.#pending = { key, promise };
    }
    const fetched = await this.#pending.promise;
    this.#cached = { key, ...fetched };
    return { token: fetched.token, expiresAt: new Date(fetched.expiresAt) };
  }

  async #fetchToken(key: string): Promise<{ token: Secret; expiresAt: number }> {
    let account: z.infer<typeof ServiceAccount>;
    try {
      account = ServiceAccount.parse(JSON.parse(key));
    } catch {
      // Not the content: it holds the private key.
      throw new Error("the service account key is not a key file of a Google service account");
    }
    const now = Math.floor(this.#now() / 1000);
    const header = {
      alg: "RS256",
      typ: "JWT",
      ...(account.private_key_id ? { kid: account.private_key_id } : {}),
    };
    const claims = {
      iss: account.client_email,
      scope: SCOPE,
      aud: account.token_uri,
      iat: now,
      exp: now + 3600,
    };
    const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key);
    const answer = await this.#fetch(account.token_uri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${base64url(signature)}`,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await answer.text();
    if (!answer.ok) {
      // Google's error says what is wrong, such as a deleted key, and holds no secret.
      throw new Error(
        `Google refused a token for ${account.client_email}: ${answer.status} ${text.slice(0, 300)}`,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {}
    const parsed = TokenAnswer.safeParse(json);
    if (!parsed.success) throw new Error("Google's answer holds no access token");
    return {
      token: new Secret(parsed.data.access_token),
      expiresAt: this.#now() + parsed.data.expires_in * 1000,
    };
  }
}
