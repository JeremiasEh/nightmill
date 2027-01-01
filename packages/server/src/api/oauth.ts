import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

/**
 * Letting apps act for people through OAuth 2.1, as the MCP specification
 * asks of an MCP server: apps such as Claude Code, Codex or ChatGPT sign up
 * themselves (RFC 7591), send the person to nightmill, where they are signed
 * in and allow or refuse it, and take the code back for a personal token,
 * proving with PKCE that they are the app that asked. The token acts as the
 * person, as the command line's does. Kept in the database, so that any
 * server may answer each step.
 */

/** Long enough to sign in first, and read what is asked. */
export const OAUTH_REQUEST_SECONDS = 600;
const MAX_CLIENTS = 10_000;
const CLIENTS_PER_ADDRESS_PER_HOUR = 20;
const MAX_PENDING = 1000;
const PENDING_PER_CLIENT = 20;

export class OAuthProblem extends Error {
  constructor(
    /** OAuth's error code, such as `invalid_request` or `invalid_grant`. */
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();
const base64url = (buffer: Buffer) => buffer.toString("base64url");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes an app's own may not be: they would run or read something in the browser. */
const FORBIDDEN_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "about:",
  "blob:",
]);

/**
 * Where an app may have the browser sent back: an https address, an http one
 * on the computer itself (RFC 8252), or a scheme of the app's own, such as
 * `cursor://`. Never with a fragment.
 */
export function redirectUriAllowed(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash !== "" || uri.length > 2000 || url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.protocol === "https:") return url.hostname !== "";
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !FORBIDDEN_SCHEMES.has(url.protocol);
}

/**
 * Whether `given` is one of the app's registered addresses. On the computer
 * itself the port may differ, as apps listen on whichever is free (RFC 8252).
 */
export function redirectUriMatches(given: string, registered: readonly string[]): boolean {
  if (registered.includes(given)) return true;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) return false;
  return registered.some((each) => {
    const other = new URL(each);
    return (
      other.protocol === "http:" &&
      other.hostname === url.hostname &&
      other.pathname === url.pathname &&
      other.search === url.search
    );
  });
}

/** What the person is asked. */
export interface OAuthRequestView {
  /** What the app calls itself: anyone can call theirs so. */
  client: string;
  /** Where the browser goes back to, with the code. */
  redirectUri: string;
  expiresAt: Date;
}

/** Who allowed it: the person, and the groups their identity provider gave them at their login. */
export interface OAuthApproval {
  userId: string;
  groups: readonly string[];
}

export class OAuthStore {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  /** Signs an app up; it acts for nobody yet. */
  async register(
    input: { name: string; redirectUris: readonly string[] },
    address: string,
  ): Promise<{ id: string; createdAt: Date }> {
    if (input.redirectUris.length === 0 || input.redirectUris.length > 10) {
      throw new OAuthProblem("invalid_redirect_uri", "give 1 to 10 redirect_uris");
    }
    const refused = input.redirectUris.find((uri) => !redirectUriAllowed(uri));
    if (refused !== undefined) {
      throw new OAuthProblem(
        "invalid_redirect_uri",
        "redirect_uris must be https, http on localhost, or a scheme of the app's own, without a fragment",
      );
    }
    await this.#sweep();
    const { rows } = await this.#pool.query<{ all: number; there: number }>(
      `select count(*)::int as all,
         count(*) filter (where address = $1 and created_at > now() - interval '1 hour')::int as there
       from oauth_clients`,
      [address],
    );
    const counts = rows[0] ?? { all: 0, there: 0 };
    if (counts.all >= MAX_CLIENTS || counts.there >= CLIENTS_PER_ADDRESS_PER_HOUR) {
      throw new OAuthProblem(
        "temporarily_unavailable",
        "too many apps signed up; try again later",
        429,
      );
    }
    const id = `nmc_${base64url(randomBytes(18))}`;
    const inserted = await this.#pool.query<{ createdAt: Date }>(
      `insert into oauth_clients (id, name, redirect_uris, address) values ($1, $2, $3, $4)
       returning created_at as "createdAt"`,
      [id, input.name, [...input.redirectUris], address],
    );
    return { id, createdAt: inserted.rows[0]?.createdAt ?? new Date() };
  }

  /**
   * Starts asking the person: after checking the app and where it goes back
   * to. Throws `OAuthProblem` with `redirect: false` problems before the
   * address is known to be the app's, so the browser is not sent there.
   */
  async start(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string | undefined;
  }): Promise<string> {
    const client = await this.#client(input.clientId);
    if (client === undefined) throw new OAuthProblem("invalid_client", "no such app signed up");
    if (!redirectUriMatches(input.redirectUri, client.redirectUris)) {
      throw new OAuthProblem("invalid_request", "redirect_uri is not one the app signed up with");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)) {
      throw new OAuthProblem("invalid_request", "code_challenge must be S256 of the verifier");
    }
    const { rows } = await this.#pool.query<{ all: number; its: number }>(
      `select count(*)::int as all, count(*) filter (where client_id = $1)::int as its
       from oauth_requests where code_sha256 is null and expires_at > now()`,
      [input.clientId],
    );
    const counts = rows[0] ?? { all: 0, its: 0 };
    if (counts.all >= MAX_PENDING || counts.its >= PENDING_PER_CLIENT) {
      throw new OAuthProblem(
        "temporarily_unavailable",
        "too many requests wait; try again later",
        429,
      );
    }
    const id = base64url(randomBytes(18));
    await this.#pool.query(
      `insert into oauth_requests (id, client_id, redirect_uri, code_challenge, state, expires_at)
       values ($1, $2, $3, $4, $5, now() + $6 * interval '1 second')`,
      [
        id,
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.state ?? null,
        OAUTH_REQUEST_SECONDS,
      ],
    );
    return id;
  }

  /** What waits for the person's decision; undefined if nothing does. */
  async find(id: string): Promise<OAuthRequestView | undefined> {
    const { rows } = await this.#pool.query<OAuthRequestView>(
      `select c.name as client, r.redirect_uri as "redirectUri", r.expires_at as "expiresAt"
       from oauth_requests r join oauth_clients c on c.id = r.client_id
       where r.id = $1 and r.code_sha256 is null and r.approved_by is null and r.expires_at > now()`,
      [id],
    );
    return rows[0];
  }

  /**
   * The person decides, once. Answers where to send the browser: back to the
   * app, with a code or with `access_denied`. Undefined if nothing waits.
   */
  async decide(id: string, decision: OAuthApproval | "deny"): Promise<string | undefined> {
    if (decision === "deny") {
      const { rows } = await this.#pool.query<{ redirectUri: string; state: string | null }>(
        `delete from oauth_requests
         where id = $1 and code_sha256 is null and approved_by is null and expires_at > now()
         returning redirect_uri as "redirectUri", state`,
        [id],
      );
      const row = rows[0];
      return row && back(row.redirectUri, { error: "access_denied", state: row.state });
    }
    const code = base64url(randomBytes(32));
    const { rows } = await this.#pool.query<{ redirectUri: string; state: string | null }>(
      `update oauth_requests
       set code_sha256 = $2, approved_by = $3, approved_groups = $4,
         expires_at = least(expires_at, now() + interval '2 minutes')
       where id = $1 and code_sha256 is null and approved_by is null and expires_at > now()
       returning redirect_uri as "redirectUri", state`,
      [id, sha256(code).toString("hex"), decision.userId, [...decision.groups]],
    );
    const row = rows[0];
    return row && back(row.redirectUri, { code, state: row.state });
  }

  /**
   * The app's code for who allowed it: once, with the verifier whose S256 it
   * asked with, from the same app and the same address.
   */
  async exchange(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<OAuthApproval & { client: string; clientId: string }> {
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) {
      throw new OAuthProblem("invalid_request", "code_verifier must be 43 to 128 characters");
    }
    // Taken by one request only, whether it succeeds or not: a code is never tried twice.
    const { rows } = await this.#pool.query<{
      clientId: string;
      redirectUri: string;
      challenge: string;
      userId: string | null;
      groups: string[] | null;
      expired: boolean;
    }>(
      `delete from oauth_requests where code_sha256 = $1
       returning client_id as "clientId", redirect_uri as "redirectUri",
         code_challenge as challenge, approved_by as "userId", approved_groups as groups,
         expires_at <= now() as expired`,
      [sha256(input.code).toString("hex")],
    );
    const row = rows[0];
    const invalid = new OAuthProblem("invalid_grant", "the code is not valid: sign in again");
    if (row === undefined || row.expired || row.userId === null) throw invalid;
    if (row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) throw invalid;
    const given = sha256(input.codeVerifier);
    if (!timingSafeEqual(given, Buffer.from(row.challenge, "base64url"))) throw invalid;
    const { rows: used } = await this.#pool.query<{ name: string }>(
      "update oauth_clients set used_at = now() where id = $1 returning name",
      [row.clientId],
    );
    return {
      userId: row.userId,
      groups: row.groups ?? [],
      client: used[0]?.name ?? "app",
      clientId: row.clientId,
    };
  }

  async #client(id: string): Promise<{ name: string; redirectUris: string[] } | undefined> {
    const { rows } = await this.#pool.query<{ name: string; redirectUris: string[] }>(
      `select name, redirect_uris as "redirectUris" from oauth_clients where id = $1`,
      [id],
    );
    return rows[0];
  }

  /** Requests nobody finished, and apps nobody allowed within a day or used in a year. */
  async #sweep(): Promise<void> {
    await this.#pool.query("delete from oauth_requests where expires_at < now()");
    await this.#pool.query(
      `delete from oauth_clients
       where (used_at is null and created_at < now() - interval '1 day')
          or used_at < now() - interval '1 year'`,
    );
  }
}

function back(redirectUri: string, parameters: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== null) url.searchParams.set(key, value);
  }
  return url.href;
}

/**
 * A personal token's name for an app, as `TOKEN_NAME` allows, such as
 * `mcp.claude-code.x7k2qd`. Each install of an app signs up by itself, so the
 * end tells two computers apart: signing in again replaces only its own token.
 */
export function tokenNameFor(client: string, clientId: string): string {
  const slug = client
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const end = createHash("sha256").update(clientId).digest("hex").slice(0, 6);
  return `mcp.${slug || "app"}.${end}`;
}
