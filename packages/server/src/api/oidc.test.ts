import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { Secret } from "@nightmill/sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { Oidc, type OidcSettings } from "./oidc.js";
import { rolesFor } from "./roles.js";
import { type ApiOptions, createApi } from "./server.js";

describe("rolesFor", () => {
  it("gives every role that matches, by name", () => {
    const rules = {
      viewer: ["everyone"],
      developer: ["group:dev"],
      "product-owner": ["group:po"],
      admin: ["user:Ada@example.com"],
    };
    const who = (email: string, ...groups: string[]) => rolesFor(rules, { email, groups });
    expect(who("jo@example.com")).toEqual(["viewer"]);
    expect(who("jo@example.com", "ops", "dev", "po")).toEqual([
      "developer",
      "product-owner",
      "viewer",
    ]);
    expect(who("ada@example.com", "dev")).toEqual(["admin", "developer", "viewer"]);
    expect(rolesFor({ admin: ["group:dev"] }, { email: "x@y.z", groups: ["everyone"] })).toEqual(
      [],
    );
  });
});

const HOST = "localhost:7080";
const CLIENT = { id: "nightmill", secret: "s3cret&/+" };
const keys = () => generateKeyPairSync("rsa", { modulusLength: 2048 });

/** An identity provider that signs in whoever `person` says. */
class FakeProvider {
  readonly #server: Server;
  readonly #key = keys();
  issuer = "";
  person: Record<string, unknown> = {};
  /** Sent by the userinfo endpoint instead of the ID token. */
  details: Record<string, unknown> | undefined;
  /** Changes the ID token. */
  forge: { claims?: Record<string, unknown>; key?: ReturnType<typeof keys> } = {};
  #logins = new Map<string, URLSearchParams>();
  requests: URLSearchParams[] = [];

  constructor() {
    this.#server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const answer = this.#answer(request.url ?? "", body, request.headers.authorization);
        response.writeHead(answer === undefined ? 400 : 200, {
          "content-type": "application/json",
        });
        response.end(JSON.stringify(answer ?? { error: "invalid_request" }));
      });
    });
  }
  async start() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    const address = this.#server.address();
    this.issuer = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  }
  stop() {
    this.#server.close();
  }
  /** What a person's browser does at the provider: signs in and is sent back. */
  authorize(address: string): string {
    const query = new URL(address).searchParams;
    const code = `code-${this.#logins.size}`;
    this.#logins.set(code, query);
    const back = new URL(query.get("redirect_uri") as string);
    back.search = new URLSearchParams({ code, state: query.get("state") as string }).toString();
    return `${back.pathname}${back.search}`;
  }
  #answer(url: string, body: string, authorization = ""): unknown {
    const { issuer } = this;
    if (url === "/.well-known/openid-configuration") {
      return {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/keys`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      };
    }
    if (url === "/keys") {
      const key = this.#key.publicKey.export({ format: "jwk" });
      return { keys: [{ ...key, kid: "1", alg: "RS256", use: "sig" }] };
    }
    if (url === "/userinfo") return { sub: this.person.sub, ...this.details };
    const form = new URLSearchParams(body);
    this.requests.push(form);
    const login = this.#logins.get(form.get("code") ?? "");
    this.#logins.delete(form.get("code") ?? "");
    if (login === undefined || form.get("client_secret") !== CLIENT.secret || authorization) return;
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer,
      aud: CLIENT.id,
      iat: now,
      exp: now + 60,
      nonce: login.get("nonce"),
      ...this.person,
      ...this.forge.claims,
    };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const text = `${encode({ alg: "RS256", kid: "1" })}.${encode(claims)}`;
    const key = (this.forge.key ?? this.#key).privateKey;
    const signature = sign("RSA-SHA256", Buffer.from(text), key).toString("base64url");
    return { access_token: "a", token_type: "Bearer", id_token: `${text}.${signature}` };
  }
}

describe.skipIf(!databaseUrl)("login at a provider", () => {
  let db: TestDatabase;
  let accounts: Accounts;
  let app: FastifyInstance;
  const provider = new FakeProvider();
  const warnings: string[] = [];

  const api = (settings: Partial<OidcSettings> = {}, publicUrl = `http://${HOST}`) => {
    const logger = {
      debug() {},
      info() {},
      warn: (text: string, fields?: object) => warnings.push(text + JSON.stringify(fields)),
      error: (text: string, fields?: object) => warnings.push(text + JSON.stringify(fields)),
    };
    const oidc = new Oidc({
      settings: {
        name: "Keycloak",
        issuer: provider.issuer,
        clientId: CLIENT.id,
        scopes: ["openid", "email"],
        groupsClaim: "groups",
        trustEmail: false,
        roles: { reviewer: ["group:dev"], admin: ["group:admins"] },
        ...settings,
      },
      secret: new Secret(CLIENT.secret),
      redirectUri: `${publicUrl}/api/v1/login/oidc/callback`,
      logger,
    });
    return createApi({ pool: db.pool, accounts, oidc, publicUrl, logger } as unknown as ApiOptions);
  };
  const get = (url: string, cookie = "", on = app) =>
    on.inject({ method: "GET", url, headers: { host: HOST, cookie } });
  type Answer = Awaited<ReturnType<typeof get>>;
  const cookieOf = (answer: Answer, name: string) => {
    const found = answer.cookies.find((each) => each.name === name);
    return found === undefined ? "" : `${name}=${encodeURIComponent(found.value)}`;
  };
  const begin = async (on = app) => {
    const started = await get("/api/v1/login/oidc", "", on);
    expect(started.statusCode).toBe(303);
    return {
      address: started.headers.location as string,
      cookie: cookieOf(started, "nightmill-oidc"),
    };
  };
  /** Logs `person` in. Where it ends, and the session if there is one. */
  const login = async (person: Record<string, unknown>, on = app) => {
    provider.person = person;
    const { address, cookie } = await begin(on);
    const end = await get(provider.authorize(address), cookie, on);
    expect(end.statusCode).toBe(303);
    const session = cookieOf(end, "nightmill");
    const view = session ? (await get("/api/v1/session", session, on)).json() : undefined;
    return { location: end.headers.location, session, view };
  };
  const jo = {
    sub: "1",
    email: "jo@example.com",
    email_verified: true,
    name: "Jo",
    groups: ["dev"],
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    await db.pool.query("insert into organizations (slug, name) values ('default', 'default')");
    accounts = new Accounts(db.pool);
    await provider.start();
    app = await api();
  });
  beforeEach(async () => {
    provider.forge = {};
    provider.details = undefined;
    warnings.length = 0;
    for (const table of ["sessions", "user_identities", "user_passwords", "memberships", "users"]) {
      await db.pool.query(`delete from ${table}`);
    }
  });
  afterAll(async () => {
    provider.stop();
    await app?.close();
    await db?.drop();
  });

  it("creates an account with the role of the provider's groups, looked up on every login", async () => {
    expect((await get("/api/v1/login")).json()).toEqual({
      oidc: { name: "Keycloak" },
      setup: true,
    });
    const first = await login(jo);
    expect(first.location).toBe("/");
    expect(first.view).toMatchObject({
      user: { email: "jo@example.com", name: "Jo" },
      role: "reviewer",
      hasPassword: false,
    });
    const admin = await login({ ...jo, email: "jo@new.example.com", groups: ["admins"] });
    expect(admin.view).toMatchObject({
      user: { id: first.view.user.id, email: "jo@new.example.com" },
      role: "admin",
    });
    expect((await accounts.list())[0]).toMatchObject({ role: "admin", local: false });

    // Out of the groups: the access ends, also where a session is still open.
    const out = await login({ ...jo, groups: [] });
    expect(out).toMatchObject({ location: "/?login=role", session: "" });
    expect((await get("/api/v1/session", admin.session)).statusCode).toBe(401);
    expect(await accounts.list()).toEqual([]);
  });

  it("ends the session after a day", async () => {
    const { session } = await login(jo);
    await db.pool.query("update sessions set expires_at = expires_at - interval '23 hours'");
    expect((await get("/api/v1/session", session)).statusCode).toBe(200);
    await db.pool.query("update sessions set expires_at = expires_at - interval '61 minutes'");
    expect((await get("/api/v1/session", session)).statusCode).toBe(401);
  });

  it("keeps nothing of people without a role", async () => {
    expect((await login({ ...jo, groups: undefined })).location).toBe("/?login=role");
    expect((await db.pool.query("select from users")).rowCount).toBe(0);
  });

  it("asks the userinfo endpoint for what the ID token leaves out", async () => {
    provider.details = { email: "jo@example.com", email_verified: true, groups: ["dev"] };
    expect((await login({ sub: "1" })).view).toMatchObject({ role: "reviewer" });
  });

  it("takes only a verified address, unless the provider is trusted", async () => {
    for (const person of [
      { ...jo, email_verified: undefined },
      { ...jo, email_verified: "true" },
      { ...jo, email: undefined },
    ]) {
      expect((await login(person)).location).toBe("/?login=email");
    }
    const trusting = await api({ trustEmail: true });
    expect((await login({ ...jo, email_verified: undefined }, trusting)).location).toBe("/");
    await trusting.close();
  });

  it("links a local account by its address; its role stays what it was", async () => {
    await accounts.add("Jo@example.com", "Jo", "viewer");
    expect((await login({ ...jo, groups: ["admins"] })).view).toMatchObject({
      role: "viewer",
      hasPassword: true,
    });
    await accounts.remove("jo@example.com");
    expect(await accounts.list()).toEqual([]);
    await login(jo);
    await expect(accounts.setRole("jo@example.com", "admin")).rejects.toThrow(/provider/);
    await expect(accounts.resetPassword("jo@example.com")).rejects.toThrow(/provider/);
  });

  it("does not give an account to whoever gets its address later", async () => {
    await login(jo);
    expect((await login({ ...jo, sub: "2" })).location).toBe("/?login=taken");
    // Nor to someone known who takes it over.
    await login({ ...jo, sub: "3", email: "ada@example.com" });
    expect((await login({ ...jo, sub: "3" })).location).toBe("/?login=taken");
  });

  it("refuses tokens that are forged or meant for something else", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const forge of [
      { key: keys() },
      { claims: { nonce: "other" } },
      { claims: { aud: "another-client" } },
      { claims: { iss: "https://evil.example.com" } },
      { claims: { exp: now - 600, iat: now - 700 } },
    ]) {
      provider.forge = forge;
      expect(await login(jo), JSON.stringify(forge.claims)).toMatchObject({
        location: "/?login=failed",
        session: "",
      });
    }
    expect((await db.pool.query("select from users")).rowCount).toBe(0);
    expect(warnings.join()).not.toContain(CLIENT.secret);
  });

  it("finishes only a login that this browser has started, and only once", async () => {
    provider.person = jo;
    const mine = await begin();
    const other = await begin();
    const back = provider.authorize(mine.address);
    for (const cookie of ["", other.cookie, "nightmill-oidc=%7B%7D", "nightmill-oidc=x"]) {
      expect((await get(back, cookie)).headers.location).toBe("/?login=failed");
    }
    expect((await get(back, mine.cookie)).headers.location).toBe("/");
    expect((await get(back, mine.cookie)).headers.location).toBe("/?login=failed");
    const query = new URL(mine.address).searchParams;
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(provider.requests.at(-1)?.get("code_verifier")).toBeTruthy();
  });

  it("says so if the provider cannot be reached, and tries again the next time", async () => {
    const lost = await api({ issuer: "http://127.0.0.1:1" });
    const answer = await get("/api/v1/login/oidc", "", lost);
    expect(answer.headers.location).toBe("/?login=unavailable");
    await lost.close();
  });

  it("checks whether a provider answers, for the setup", async () => {
    const check = (issuer: string) =>
      new Oidc({
        settings: {
          name: "x",
          issuer,
          clientId: CLIENT.id,
          scopes: [],
          groupsClaim: "groups",
          trustEmail: false,
          roles: {},
        },
        secret: undefined,
        redirectUri: "http://localhost:7080/api/v1/login/oidc/callback",
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      }).check();
    await expect(check(provider.issuer)).resolves.toBeUndefined();
    await expect(check("http://127.0.0.1:1")).rejects.toMatchObject({ problem: "unavailable" });
  });

  it("starts at nightmill's own address", async () => {
    const secure = await api({}, "https://nightmill.example.com");
    const local = await get("/api/v1/login/oidc", "", secure);
    expect(local.headers.location).toBe("https://nightmill.example.com/api/v1/login/oidc");
    const own = await secure.inject({
      url: "/api/v1/login/oidc",
      headers: { host: "nightmill.example.com" },
    });
    expect(own.cookies[0]).toMatchObject({
      name: "__Host-nightmill-oidc",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });
    await secure.close();
  });

  it("is not there without a provider", async () => {
    const plain = await createApi({
      pool: db.pool,
      accounts,
      publicUrl: `http://${HOST}`,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as unknown as ApiOptions);
    expect((await get("/api/v1/login", "", plain)).json()).toMatchObject({ oidc: null });
    expect((await get("/api/v1/login/oidc", "", plain)).statusCode).toBe(401);
    await plain.close();
  });
});
