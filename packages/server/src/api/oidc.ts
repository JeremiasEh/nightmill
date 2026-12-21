import type { Logger, Secret } from "@nightmill/sdk";
import * as oidc from "openid-client";
import type { Identity } from "./accounts.js";
import type { RoleRules } from "./roles.js";
import { rolesFor } from "./roles.js";
import type { LoginProblem } from "./types.js";

export interface OidcSettings {
  /** What the button on the login page says. */
  name: string;
  issuer: string;
  clientId: string;
  scopes: readonly string[];
  groupsClaim: string;
  trustEmail: boolean;
  roles: RoleRules;
}

/** What the browser keeps between leaving for the provider and coming back. */
export interface Transaction {
  state: string;
  nonce: string;
  verifier: string;
}

/** A login that did not work, with what the login page may say about it. */
export class LoginError extends Error {
  constructor(
    readonly problem: LoginProblem,
    message: string,
  ) {
    super(message);
  }
}

const TIMEOUT_SECONDS = 10;

/**
 * Login at an OpenID Connect provider: the authorization code flow with PKCE,
 * state and nonce. The ID token's signature is checked against the provider's
 * keys. Tokens are used once to learn who someone is, and then forgotten.
 */
export class Oidc {
  readonly #settings: OidcSettings;
  /** Undefined for a public client. */
  readonly #secret: Secret | undefined;
  readonly #redirectUri: string;
  readonly #logger: Logger;
  #configuration: Promise<oidc.Configuration> | undefined;

  constructor(options: {
    settings: OidcSettings;
    secret: Secret | undefined;
    redirectUri: string;
    logger: Logger;
  }) {
    this.#settings = options.settings;
    this.#secret = options.secret;
    this.#redirectUri = options.redirectUri;
    this.#logger = options.logger;
  }

  get name(): string {
    return this.#settings.name;
  }

  /** Asked for when it is needed first, so that nightmill runs without the provider too. */
  async #provider(): Promise<oidc.Configuration> {
    this.#configuration ??= this.#discover();
    try {
      return await this.#configuration;
    } catch (error) {
      this.#configuration = undefined;
      throw new LoginError("unavailable", `cannot reach the provider: ${describe(error)}`);
    }
  }

  async #discover(): Promise<oidc.Configuration> {
    const { issuer, clientId } = this.#settings;
    const url = new URL(issuer);
    // The configuration allows plain HTTP only for a provider on this very host.
    const insecure = url.protocol === "http:" ? [oidc.allowInsecureRequests] : [];
    const found = await oidc.discovery(url, clientId, undefined, oidc.None(), {
      execute: insecure,
      timeout: TIMEOUT_SECONDS,
    });
    const server = found.serverMetadata();
    if (server.issuer.includes("{")) {
      throw new Error("the issuer stands for many organizations; use the address of your own");
    }
    const methods = server.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    const secret = this.#secret?.reveal();
    const authentication =
      secret === undefined
        ? oidc.None()
        : methods.includes("client_secret_post")
          ? oidc.ClientSecretPost(secret)
          : oidc.ClientSecretBasic(secret);
    const configuration = new oidc.Configuration(server, clientId, undefined, authentication);
    configuration.timeout = TIMEOUT_SECONDS;
    for (const allow of insecure) allow(configuration);
    oidc.enableNonRepudiationChecks(configuration);
    return configuration;
  }

  /** Whether the provider answers at `issuer`; throws a `LoginError` if not. */
  async check(): Promise<void> {
    await this.#provider();
  }

  /** Where to send the browser. */
  async begin(): Promise<{ url: URL; transaction: Transaction }> {
    const provider = await this.#provider();
    const transaction = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
    };
    const url = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: this.#redirectUri,
      scope: this.#settings.scopes.join(" "),
      state: transaction.state,
      nonce: transaction.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(transaction.verifier),
      code_challenge_method: "S256",
    });
    return { url, transaction };
  }

  /** Who came back. `search` is the query the provider sent the browser back with. */
  async finish(search: string, transaction: Transaction): Promise<Identity> {
    const provider = await this.#provider();
    const back = new URL(this.#redirectUri);
    back.search = search;
    let claims: Record<string, unknown>;
    let issuer: string;
    let subject: string;
    try {
      const tokens = await oidc.authorizationCodeGrant(provider, back, {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.verifier,
        idTokenExpected: true,
      });
      const token = tokens.claims();
      if (token === undefined) throw new Error("the provider sent no ID token");
      issuer = token.iss;
      subject = token.sub;
      claims = { ...token };
      // Some providers put only the bare minimum into the ID token.
      const complete = [claims.email, claims[this.#settings.groupsClaim]].every(
        (claim) => claim !== undefined,
      );
      if (!complete && provider.serverMetadata().userinfo_endpoint !== undefined) {
        claims = {
          ...(await oidc.fetchUserInfo(provider, tokens.access_token, subject)),
          ...token,
        };
      }
    } catch (error) {
      throw new LoginError("failed", describe(error));
    }
    const { email, email_verified: verified, name } = claims;
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new LoginError("email", "the provider sent no e-mail address");
    }
    if (verified !== true && !this.#settings.trustEmail) {
      throw new LoginError(
        "email",
        "the provider does not say that the e-mail address is verified",
      );
    }
    const groups = [claims[this.#settings.groupsClaim]]
      .flat()
      .filter((group): group is string => typeof group === "string");
    const roles = rolesFor(this.#settings.roles, { email, groups });
    if (roles.length === 0) {
      // Group names are what someone needs to set this up; the person is not named.
      this.#logger.warn("a login matches no role", { groups: groups.slice(0, 50) });
    }
    return {
      issuer,
      subject,
      groups,
      email,
      name: typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 200) : email,
      roles,
    };
  }
}

/** The library's errors have the reason in `cause` or `error_description`. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { error_description: description, cause } = error as {
    error_description?: unknown;
    cause?: unknown;
  };
  const detail = description ?? (cause instanceof Error ? cause.message : undefined);
  return typeof detail === "string" ? `${error.message}: ${detail}` : error.message;
}
