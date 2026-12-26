import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Account, Accounts } from "./accounts.js";
import { type Actor, audit } from "./audit.js";
import { BUILT_IN_ROLES, isRole, type Role } from "./roles.js";

/** Recognizable in logs and by secret scanners. */
export const TOKEN_PREFIX = "nmt_";
const TOKEN = /^nmt_[A-Za-z0-9_-]{43}$/;
export const MAX_TOKEN_DAYS = 366;
export const TOKEN_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** One of a person's own tokens, such as of a command line they signed in. */
export interface PersonalTokenView {
  id: string;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}

/** A token's role: one of the roles, or `audit` for a token that only reads the audit log. */
export type TokenRole = Role | "audit";

export interface ApiTokenView {
  id: string;
  name: string;
  role: TokenRole;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}

/** Thrown for what the caller asked wrongly; the message says what. */
export class TokenProblem extends Error {}

/**
 * Tokens for scripts and CI: they belong to the organization, have a role,
 * and always expire. Only their SHA-256 is stored; the token itself is shown
 * once, when it is made.
 */
export class ApiTokens {
  readonly #pool: Pool;
  readonly #accounts: Pick<Accounts, "byUser"> | undefined;

  /** Without `accounts`, personal tokens do not work. */
  constructor(pool: Pool, accounts?: Pick<Accounts, "byUser">) {
    this.#pool = pool;
    this.#accounts = accounts;
  }

  /**
   * A personal token for `account`, such as for the command line: it acts as
   * them, with their roles as they are when it is used, and only on the
   * routes any token reaches.
   */
  async createPersonal(
    input: { name: string; days: number },
    account: Account,
  ): Promise<{ token: string; view: PersonalTokenView }> {
    if (!TOKEN_NAME.test(input.name)) {
      throw new TokenProblem("a name of lowercase letters, digits and `._-`, at most 63");
    }
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_TOKEN_DAYS) {
      throw new TokenProblem(`it must expire in 1 to ${MAX_TOKEN_DAYS} days`);
    }
    if (account.token !== undefined) throw new TokenProblem("a token cannot make tokens");
    const orgId = account.orgIds[0];
    if (orgId === undefined) throw new TokenProblem("the account belongs to no organization");
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    return this.#transaction(async (client) => {
      // The same name again replaces the earlier one, as signing in again on the same computer does.
      await client.query(
        `update api_tokens set revoked_at = now()
         where user_id = $1 and name = $2 and revoked_at is null`,
        [account.id, input.name],
      );
      const { rows } = await client.query<{ id: string; createdAt: Date; expiresAt: Date }>(
        `insert into api_tokens (org_id, name, token_sha256, role, created_by, user_id, groups, expires_at)
         values ($1, $2, $3, $4, $5, $5, $6, now() + make_interval(days => $7))
         returning id, created_at as "createdAt", expires_at as "expiresAt"`,
        [
          orgId,
          input.name,
          sha256(token),
          account.role,
          account.id,
          [...(account.groups ?? [])],
          input.days,
        ],
      );
      const row = rows[0] as { id: string; createdAt: Date; expiresAt: Date };
      await audit(
        client,
        { id: account.id, name: account.email },
        {
          action: "personal_token.created",
          subject: account.email,
          details: { name: input.name, expiresAt: row.expiresAt.toISOString() },
        },
      );
      return {
        token,
        view: {
          id: row.id,
          name: input.name,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
          lastUsedAt: null,
        },
      };
    });
  }

  /** A person's own tokens that can still be used. */
  async listPersonal(userId: string): Promise<PersonalTokenView[]> {
    const { rows } = await this.#pool.query<PersonalTokenView>(
      `select id, name, created_at as "createdAt", expires_at as "expiresAt", last_used_at as "lastUsedAt"
       from api_tokens
       where user_id = $1 and revoked_at is null and expires_at > now()
       order by created_at desc`,
      [userId],
    );
    return rows;
  }

  /** Revokes one of a person's own tokens; false if there is no such one. */
  async revokePersonal(id: string, userId: string, by: Actor): Promise<boolean> {
    return this.#transaction(async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `update api_tokens set revoked_at = now()
         where id = $1 and user_id = $2 and revoked_at is null returning name`,
        [id, userId],
      );
      const row = rows[0];
      if (row === undefined) return false;
      await audit(client, by, {
        action: "personal_token.revoked",
        subject: by.name,
        details: { name: row.name },
      });
      return true;
    });
  }

  async create(
    input: { name: string; role: TokenRole; days: number },
    by: Account,
  ): Promise<{ token: string; view: ApiTokenView }> {
    if (!TOKEN_NAME.test(input.name)) {
      throw new TokenProblem("a name of lowercase letters, digits and `._-`, at most 63");
    }
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_TOKEN_DAYS) {
      throw new TokenProblem(`it must expire in 1 to ${MAX_TOKEN_DAYS} days`);
    }
    const orgId = by.orgIds[0];
    if (orgId === undefined) throw new TokenProblem("the account belongs to no organization");
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    return this.#transaction(async (client) => {
      const { rows } = await client.query<{ id: string; createdAt: Date; expiresAt: Date }>(
        `insert into api_tokens (org_id, name, token_sha256, role, created_by, expires_at)
         values ($1, $2, $3, $4, $5, now() + make_interval(days => $6))
         on conflict do nothing
         returning id, created_at as "createdAt", expires_at as "expiresAt"`,
        [orgId, input.name, sha256(token), input.role, by.id, input.days],
      );
      const row = rows[0];
      if (row === undefined) throw new TokenProblem(`a token named ${input.name} exists`);
      await audit(
        client,
        { id: by.id, name: by.email },
        {
          action: "api_token.created",
          subject: input.name,
          details: { role: input.role, expiresAt: row.expiresAt.toISOString() },
        },
      );
      return {
        token,
        view: {
          id: row.id,
          name: input.name,
          role: input.role,
          createdBy: by.email,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
          lastUsedAt: null,
        },
      };
    });
  }

  /** Those that can still be used. */
  async list(orgIds: readonly string[]): Promise<ApiTokenView[]> {
    const { rows } = await this.#pool.query<ApiTokenView>(
      `select t.id, t.name, t.role, u.email as "createdBy", t.created_at as "createdAt",
         t.expires_at as "expiresAt", t.last_used_at as "lastUsedAt"
       from api_tokens t join users u on u.id = t.created_by
       where t.org_id = any($1) and t.user_id is null and t.revoked_at is null and t.expires_at > now()
       order by t.name`,
      [orgIds],
    );
    return rows;
  }

  /** False if there is no such token that can still be used. */
  async revoke(name: string, orgIds: readonly string[], by: Actor): Promise<boolean> {
    return this.#transaction(async (client) => {
      const { rowCount } = await client.query(
        `update api_tokens set revoked_at = now()
         where org_id = any($1) and name = $2 and user_id is null and revoked_at is null`,
        [orgIds, name],
      );
      if (rowCount === 0) return false;
      await audit(client, by, { action: "api_token.revoked", subject: name });
      return true;
    });
  }

  /** The account a token stands for, if it is valid. */
  async authenticate(token: string): Promise<Account | undefined> {
    if (!TOKEN.test(token)) return undefined;
    const hash = sha256(token);
    const { rows } = await this.#pool.query<{
      id: string;
      name: string;
      role: string;
      orgId: string;
      stale: boolean;
      userId: string | null;
      groups: string[];
    }>(
      `select id, name, role, org_id as "orgId", user_id as "userId", groups,
         coalesce(last_used_at < now() - interval '5 minutes', true) as stale
       from api_tokens
       where token_sha256 = $1 and revoked_at is null and expires_at > now()`,
      [hash],
    );
    const row = rows[0];
    if (row === undefined || !(isRole(row.role) || row.role === "audit")) return undefined;
    if (row.stale) {
      await this.#pool.query("update api_tokens set last_used_at = now() where id = $1", [row.id]);
    }
    if (row.role === "audit") {
      // Nothing beyond the audit log: the API lets it reach only that.
      return {
        id: `token:${row.name}`,
        email: `token:${row.name}`,
        name: row.name,
        orgIds: [row.orgId],
        role: "viewer",
        roles: [],
        permissions: { access: "viewer", gates: new Set(), answers: false },
        hasPassword: false,
        token: { id: row.id, audit: true },
      };
    }
    if (row.userId !== null) {
      // The person, as they are now: without access, the token is of no use either.
      const person = await this.#accounts?.byUser(row.userId, row.groups);
      return person && { ...person, token: { id: row.id, personal: true } };
    }
    return {
      id: `token:${row.name}`,
      email: `token:${row.name}`,
      name: row.name,
      orgIds: [row.orgId],
      role: row.role,
      // A token has one of the built-in roles, which no setting changes.
      roles: [row.role],
      permissions: {
        access: row.role,
        gates: new Set(BUILT_IN_ROLES[row.role].gates),
        answers: BUILT_IN_ROLES[row.role].answers,
      },
      hasPassword: false,
      token: { id: row.id },
    };
  }

  async #transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
}
