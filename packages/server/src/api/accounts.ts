import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { type Actor, audit, COMMAND_LINE, IDENTITY_PROVIDER } from "./audit.js";
import { generatePassword, hashPassword, verifyPassword } from "./passwords.js";
import { type Permissions, type Role, RoleCatalog, weakest } from "./roles.js";

/** Someone who is signed in. */
export interface Account {
  id: string;
  email: string;
  name: string;
  /** Organizations the account belongs to. */
  orgIds: string[];
  /** What its roles reach: the least in any of them. An instance has only one organization so far. */
  role: Role;
  /** Its roles, by name, such as `product-owner`. */
  roles: string[];
  /** What all of its roles together may do. */
  permissions: Permissions;
  hasPassword: boolean;
  /**
   * Set when an API token stands for the account. `personal`: the person's
   * own, such as of the command line, acting as them; otherwise the
   * organization's, not a person.
   */
  /** `audit`: a token that reads the audit log and nothing else, such as for a SIEM. */
  token?: { id: string; personal?: true; audit?: true };
  /** The identity provider's groups at the session's login; none for passwords and tokens. */
  groups?: readonly string[];
}

/** Who someone is, according to the OpenID Connect provider. */
export interface Identity {
  issuer: string;
  subject: string;
  email: string;
  name: string;
  /** The roles the provider's groups give, by name; none: no access. */
  roles: readonly string[];
  /** The provider's groups, for roles in projects. */
  groups?: readonly string[];
}

export class AccountError extends Error {}
/** Too many passwords are being checked already, or were wrong. */
export class BusyError extends Error {}

const SESSION_DAYS = 30;
/** Short, because a role is only looked up at the provider on login. */
const OIDC_SESSION_DAYS = 1;
const IDLE_DAYS = 7;
/** Checking a password takes 32 MB and some CPU time, so strangers must not start many at once. */
const MAX_CHECKS = 4;
/** Wrong passwords per address and minute. Slows down guessing, but locks nobody out for long. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 60_000;
/** Of passwords people choose themselves. */
export const MIN_PASSWORD_LENGTH = 15;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Accounts and their sessions. Local ones are made on the command line only:
 * nightmill picks the first password; people can change it. Others come from
 * an OpenID Connect provider, which then also decides about their role.
 */
export class Accounts {
  readonly #pool: Pool;
  #checks = 0;
  /** When the last wrong passwords for an address came, oldest first. */
  readonly #failures = new Map<string, number[]>();
  /** Checked when the account does not exist, so that the answer takes equally long. */
  #decoy: Promise<string> | undefined;

  readonly #roles: RoleCatalog;

  constructor(pool: Pool, roles: RoleCatalog = new RoleCatalog()) {
    this.#pool = pool;
    this.#roles = roles;
  }

  /** The roles of this instance. */
  get roles(): RoleCatalog {
    return this.#roles;
  }

  #checkRole(role: string): void {
    if (!this.#roles.has(role)) {
      throw new AccountError(
        `there is no role ${role}: one of ${Object.keys(this.#roles.roles).join(", ")}`,
      );
    }
  }

  async #transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Creates an account in the instance's organization; returns the password, which is not kept. */
  async add(
    email: string,
    name?: string,
    role = "admin",
    { by = COMMAND_LINE }: { by?: Actor } = {},
  ): Promise<string> {
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new AccountError(`not an e-mail address: ${email}`);
    this.#checkRole(role);
    const password = generatePassword();
    const hash = await hashPassword(password);
    await this.#transaction(async (client) => {
      const orgId = await this.#organization(client);
      // The user may be left from an account that was removed.
      const user = await client.query(
        `insert into users (email, display_name) values ($1, coalesce($2, $1))
         on conflict (lower(email)) do update
           set display_name = coalesce($2, users.display_name), updated_at = now()
         returning id`,
        [email, name ?? null],
      );
      const added = await client.query(
        "insert into user_passwords (user_id, hash) values ($1, $2) on conflict do nothing",
        [user.rows[0].id, hash],
      );
      if (added.rowCount === 0) throw new AccountError(`${email} has an account already`);
      await this.#setRoles(client, orgId, user.rows[0].id, [role]);
      await audit(client, by, { action: "user.added", subject: email, details: { role } });
    });
    return password;
  }

  /** Whether nobody may change everything yet: then the first administrator is set up. */
  async needsAdmin(): Promise<boolean> {
    const { rows } = await this.#pool.query<{ needed: boolean }>(
      "select not exists (select from memberships where role = any($1)) as needed",
      [this.#roles.adminRoles()],
    );
    return rows[0]?.needed ?? true;
  }

  /**
   * Creates the first administrator, with the password they chose, and returns
   * the token of their session. Refused once there is an administrator.
   */
  async addFirstAdmin({
    email,
    name,
    password,
  }: {
    email: string;
    name: string;
    password: string;
  }): Promise<string> {
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new AccountError(`not an e-mail address: ${email}`);
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new AccountError(`use at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const hash = await hashPassword(password);
    return this.#transaction(async (client) => {
      // Two at once must not both become the first.
      await client.query("select pg_advisory_xact_lock(hashtext('nightmill:first-admin'))");
      const admins = await client.query("select from memberships where role = any($1)", [
        this.#roles.adminRoles(),
      ]);
      if ((admins.rowCount ?? 0) > 0) {
        throw new AccountError("nightmill has an administrator already; sign in");
      }
      const orgId = await this.#organization(client);
      const user = await client.query<{ id: string }>(
        `insert into users (email, display_name) values ($1, $2)
         on conflict (lower(email)) do update set display_name = $2, updated_at = now()
         returning id`,
        [email, name],
      );
      const userId = user.rows[0]?.id as string;
      // The user may be left from an account that was removed; an account is not taken over.
      const taken = await client.query(
        `select from user_passwords where user_id = $1
         union all select from user_identities where user_id = $1`,
        [userId],
      );
      if ((taken.rowCount ?? 0) > 0) {
        throw new AccountError(
          `${email} has an account already: make it an administrator with \`nightmill user role\``,
        );
      }
      await client.query("insert into user_passwords (user_id, hash) values ($1, $2)", [
        userId,
        hash,
      ]);
      await this.#setRoles(client, orgId, userId, ["admin"]);
      await audit(
        client,
        { name: "the setup code" },
        { action: "user.added", subject: email, details: { role: "admin" } },
      );
      const token = randomBytes(32).toString("base64url");
      await client.query(
        `insert into sessions (token_sha256, user_id, expires_at)
         values ($1, $2, now() + make_interval(days => $3))`,
        [sha256(token), userId, SESSION_DAYS],
      );
      return token;
    });
  }

  async #organization(client: PoolClient): Promise<string> {
    const { rows } = await client.query("select id from organizations where slug = 'default'");
    if (rows.length === 0) throw new AccountError("start the nightmill server once first");
    return rows[0].id;
  }

  /**
   * In place of the roles the user had; none takes them all away. Returns
   * the roles they had, by name, as a text for the audit log; undefined if none.
   */
  async #setRoles(
    client: PoolClient,
    orgId: string,
    userId: string,
    roles: readonly string[],
  ): Promise<string | undefined> {
    const { rows } = await client.query<{ role: string }>(
      "delete from memberships where org_id = $1 and user_id = $2 returning role",
      [orgId, userId],
    );
    for (const role of this.#roles.known(roles)) {
      await client.query("insert into memberships (org_id, user_id, role) values ($1, $2, $3)", [
        orgId,
        userId,
        role,
      ]);
    }
    return rows.length === 0 ? undefined : namesOf(rows.map((row) => row.role));
  }

  async list(): Promise<
    {
      email: string;
      name: string;
      role: Role | undefined;
      roles: string[];
      local: boolean;
      lastSeenAt: Date | null;
    }[]
  > {
    const { rows } = await this.#pool.query(
      `select u.email, u.display_name as name, p.user_id is not null as local,
         array(select m.role from memberships m where m.user_id = u.id) as roles,
         (select max(s.last_seen_at) from sessions s where s.user_id = u.id) as "lastSeenAt"
       from users u left join user_passwords p on p.user_id = u.id
       where p.user_id is not null or exists (select from memberships m where m.user_id = u.id)
       order by lower(u.email)`,
    );
    return rows.map(({ roles, ...row }) => ({
      ...row,
      role: this.#roles.accessOf(roles),
      roles: [...roles].sort(),
    }));
  }

  /** Locks the account. `local`: only one with a password will do. */
  async #find(client: PoolClient, email: string, { local = true } = {}): Promise<string> {
    const { rows } = await client.query(
      `select u.id, p.user_id is not null as local,
         exists (select from user_identities i where i.user_id = u.id) as elsewhere
       from users u left join user_passwords p on p.user_id = u.id
       where lower(u.email) = lower($1) for update of u`,
      [email],
    );
    const user = rows[0];
    if (!user?.local && !user?.elsewhere) throw new AccountError(`no account ${email}`);
    if (local && !user.local) {
      throw new AccountError(
        `${email} signs in through your OpenID Connect provider; change it there`,
      );
    }
    return user.id;
  }

  /** Counts at once, also for sessions that exist. */
  async setRole(
    email: string,
    role: string,
    { keepAnAdmin = false, by = COMMAND_LINE }: { keepAnAdmin?: boolean; by?: Actor } = {},
  ): Promise<void> {
    this.#checkRole(role);
    await this.#transaction(async (client) => {
      const id = await this.#find(client, email);
      const orgId = await this.#organization(client);
      const before = await this.#setRoles(client, orgId, id, [role]);
      if (keepAnAdmin) await this.#keepAnAdmin(client, orgId);
      if (before !== role) {
        await audit(client, by, {
          action: "user.role_changed",
          subject: email,
          details: { role, before: before ?? null },
        });
      }
    });
  }

  /**
   * Refuses a change that leaves nobody who may change everything. The
   * command line allows it: then the setup code makes a new administrator.
   */
  async #keepAnAdmin(client: PoolClient, orgId: string): Promise<void> {
    const { rows } = await client.query(
      "select count(*)::int as admins from memberships where org_id = $1 and role = any($2)",
      [orgId, this.#roles.adminRoles()],
    );
    if (rows[0].admins === 0) {
      throw new AccountError("nightmill needs at least one administrator");
    }
  }

  /** Sets a new password and logs the account out everywhere. */
  async resetPassword(email: string, { by = COMMAND_LINE }: { by?: Actor } = {}): Promise<string> {
    const password = generatePassword();
    const hash = await hashPassword(password);
    await this.#transaction(async (client) => {
      const id = await this.#find(client, email);
      await client.query(
        "update user_passwords set hash = $2, updated_at = now() where user_id = $1",
        [id, hash],
      );
      await client.query("delete from sessions where user_id = $1", [id]);
      await audit(client, by, { action: "user.password_reset", subject: email });
    });
    return password;
  }

  /** Takes away all access. The user stays, because the history of tickets names it. */
  async remove(
    email: string,
    { keepAnAdmin = false, by = COMMAND_LINE }: { keepAnAdmin?: boolean; by?: Actor } = {},
  ): Promise<void> {
    await this.#transaction(async (client) => {
      const id = await this.#find(client, email, { local: false });
      await client.query("delete from sessions where user_id = $1", [id]);
      await client.query("delete from user_identities where user_id = $1", [id]);
      await client.query("delete from user_passwords where user_id = $1", [id]);
      await client.query("delete from memberships where user_id = $1", [id]);
      if (keepAnAdmin) await this.#keepAnAdmin(client, await this.#organization(client));
      await audit(client, by, { action: "user.removed", subject: email });
    });
  }

  /** The account's id and password hash, if the password is right. */
  async #verify(
    email: string,
    password: string,
  ): Promise<{ id: string; hash: string } | undefined> {
    const now = Date.now();
    for (const [address, times] of this.#failures) {
      const recent = times.filter((time) => now - time < FAILURE_WINDOW_MS);
      if (recent.length === 0) this.#failures.delete(address);
      else this.#failures.set(address, recent);
    }
    const address = email.toLowerCase();
    // Also for addresses without an account, so that this does not tell which ones exist.
    if ((this.#failures.get(address)?.length ?? 0) >= MAX_FAILURES) {
      throw new BusyError("too many wrong passwords; try again in a minute");
    }
    if (this.#checks >= MAX_CHECKS) throw new BusyError("too many logins at once; try again");
    this.#checks++;
    try {
      const { rows } = await this.#pool.query<{ id: string; hash: string }>(
        `select u.id, p.hash from users u join user_passwords p on p.user_id = u.id
         where lower(u.email) = lower($1)`,
        [email],
      );
      const user = rows[0];
      this.#decoy ??= hashPassword(generatePassword());
      const right = await verifyPassword(password, user?.hash ?? (await this.#decoy));
      if (user !== undefined && right) return user;
      this.#failures.set(address, [...(this.#failures.get(address) ?? []), now]);
      return undefined;
    } finally {
      this.#checks--;
    }
  }

  /** Whether the password is the account's: to confirm a step that needs more than a session. */
  async checkPassword(email: string, password: string): Promise<boolean> {
    return (await this.#verify(email, password)) !== undefined;
  }

  /** The token of a new session, or undefined if e-mail or password are wrong. */
  async login(email: string, password: string): Promise<string | undefined> {
    const user = await this.#verify(email, password);
    if (user === undefined) return undefined;
    const token = randomBytes(32).toString("base64url");
    // Only if the password is still the one that was checked.
    const { rowCount } = await this.#pool.query(
      `insert into sessions (token_sha256, user_id, expires_at)
       select $1, p.user_id, now() + make_interval(days => $4) from user_passwords p
       where p.user_id = $2 and p.hash = $3 for share`,
      [sha256(token), user.id, user.hash, SESSION_DAYS],
    );
    return rowCount === 1 ? token : undefined;
  }

  /**
   * The token of a new session for someone the provider vouches for. The first
   * time, they get an account, or the one with their e-mail address. The
   * provider decides about the role, unless it is a local account: those keep
   * the one they got on the command line.
   */
  async loginWith(identity: Identity): Promise<{ token: string } | { problem: "role" | "taken" }> {
    const { issuer, subject, email, name } = identity;
    const roles = this.#roles.known(identity.roles);
    const role = roles.length === 0 ? undefined : namesOf(roles);
    return this.#transaction(async (client) => {
      // Two first logins at once must not make two accounts.
      await client.query("select pg_advisory_xact_lock(hashtext('nightmill:oidc-login'))");
      const orgId = await this.#organization(client);
      const known = await client.query<{ id: string }>(
        "select user_id as id from user_identities where issuer = $1 and subject = $2",
        [issuer, subject],
      );
      const same = await client.query<{ id: string; linked: boolean }>(
        `select u.id, exists (select from user_identities i where i.user_id = u.id and i.issuer = $2)
           as linked
         from users u where lower(u.email) = lower($1)`,
        [email, issuer],
      );
      const id = known.rows[0]?.id;
      const other = same.rows[0];
      // An address can be given to somebody else. That must not give them the account, too.
      if (other !== undefined && other.id !== id && (id !== undefined || other.linked)) {
        return { problem: "taken" };
      }
      let userId = id ?? other?.id;
      if (userId === undefined) {
        // Nothing is kept of people without access.
        if (role === undefined) return { problem: "role" };
        const added = await client.query<{ id: string }>(
          "insert into users (email, display_name) values ($1, $2) returning id",
          [email, name],
        );
        userId = added.rows[0]?.id as string;
      } else {
        await client.query(
          "update users set email = $2, display_name = $3, updated_at = now() where id = $1",
          [userId, email, name],
        );
      }
      const local = await client.query("select from user_passwords where user_id = $1 for share", [
        userId,
      ]);
      // An account SCIM keeps gets its role from SCIM; the login only says who it is.
      const scim = await client.query<{ active: boolean; roles: string }>(
        `select s.active, (select count(*) from memberships m where m.user_id = s.user_id) as roles
         from scim_users s where s.user_id = $1`,
        [userId],
      );
      const managed = scim.rows[0];
      if (local.rowCount === 0 && managed !== undefined) {
        if (!managed.active || Number(managed.roles) === 0) return { problem: "role" };
      } else if (local.rowCount === 0) {
        const before = await this.#setRoles(client, orgId, userId, roles);
        if (before !== role) {
          await audit(client, IDENTITY_PROVIDER, {
            action: before === undefined ? "user.added" : "user.role_changed",
            subject: email,
            details: { role: role ?? null, ...(before === undefined ? {} : { before }) },
          });
        }
        if (role === undefined) {
          await client.query("delete from sessions where user_id = $1", [userId]);
          return { problem: "role" };
        }
      }
      if (id === undefined) {
        await client.query(
          "insert into user_identities (issuer, subject, user_id) values ($1, $2, $3)",
          [issuer, subject, userId],
        );
      }
      const token = randomBytes(32).toString("base64url");
      await client.query(
        `insert into sessions (token_sha256, user_id, expires_at, groups)
         values ($1, $2, now() + make_interval(days => $3), $4)`,
        [sha256(token), userId, OIDC_SESSION_DAYS, (identity.groups ?? []).slice(0, 500)],
      );
      return { token };
    });
  }

  /**
   * Sets a password the account's owner chose, and ends all sessions but the
   * one with `token`. False if the current password is wrong.
   */
  async changePassword(
    email: string,
    { current, next, token }: { current: string; next: string; token: string },
  ): Promise<boolean> {
    if (next.length < MIN_PASSWORD_LENGTH) {
      throw new AccountError(`use at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const user = await this.#verify(email, current);
    if (user === undefined) return false;
    const hash = await hashPassword(next);
    return this.#transaction(async (client) => {
      // Only if the password is still the one that was checked.
      const { rowCount } = await client.query(
        "update user_passwords set hash = $3, updated_at = now() where user_id = $1 and hash = $2",
        [user.id, user.hash, hash],
      );
      if (rowCount === 0) return false;
      await client.query("delete from sessions where user_id = $1 and token_sha256 <> $2", [
        user.id,
        sha256(token),
      ]);
      await audit(
        client,
        { id: user.id, name: email },
        { action: "user.password_changed", subject: email },
      );
      return true;
    });
  }

  /** Who a session belongs to, if it is valid. */
  async authenticate(token: string): Promise<Account | undefined> {
    const hash = sha256(token);
    const { rows } = await this.#pool.query<
      Pick<Account, "id" | "email" | "name" | "hasPassword"> & {
        stale: boolean;
        orgId: string;
        roles: string[];
        groups: string[];
      }
    >(
      `select u.id, u.email, u.display_name as name, m.org_id as "orgId",
         array_agg(m.role) as roles,
         exists (select from user_passwords p where p.user_id = u.id) as "hasPassword",
         s.last_seen_at < now() - interval '5 minutes' as stale,
         -- The provider's groups at login, and those SCIM keeps.
         s.groups || coalesce(array(select g.display_name from scim_group_members sm
           join scim_groups g on g.id = sm.group_id where sm.user_id = u.id), '{}') as groups
       from sessions s
       join users u on u.id = s.user_id
       join memberships m on m.user_id = u.id
       where s.token_sha256 = $1 and s.expires_at > now()
         and s.last_seen_at > now() - make_interval(days => $2)
       group by u.id, s.token_sha256, s.groups, m.org_id`,
      [hash, IDLE_DAYS],
    );
    const account = this.#accountOf(rows);
    if (account === undefined) return undefined;
    if (rows[0]?.stale) {
      await this.#pool.query("update sessions set last_seen_at = now() where token_sha256 = $1", [
        hash,
      ]);
    }
    return account;
  }

  /**
   * The account of a person, with their roles as they are now and `groups`
   * as the identity provider gave them at a login; undefined once they have
   * no access.
   */
  async byUser(userId: string, groups: readonly string[]): Promise<Account | undefined> {
    const { rows } = await this.#pool.query<
      Pick<Account, "id" | "email" | "name" | "hasPassword"> & {
        orgId: string;
        roles: string[];
        groups: string[];
      }
    >(
      `select u.id, u.email, u.display_name as name, m.org_id as "orgId",
         array_agg(m.role) as roles,
         exists (select from user_passwords p where p.user_id = u.id) as "hasPassword",
         $2::text[] || coalesce(array(select g.display_name from scim_group_members sm
           join scim_groups g on g.id = sm.group_id where sm.user_id = u.id), '{}') as groups
       from users u
       join memberships m on m.user_id = u.id
       where u.id = $1
       group by u.id, m.org_id`,
      [userId, [...groups]],
    );
    return this.#accountOf(rows);
  }

  /** An account from its rows, one per organization; undefined without access. */
  #accountOf(
    rows: (Pick<Account, "id" | "email" | "name" | "hasPassword"> & {
      orgId: string;
      roles: string[];
      groups: string[];
    })[],
  ): Account | undefined {
    const memberships = rows.flatMap(({ orgId, roles }) => {
      const permissions = this.#roles.permissionsOf(roles);
      return permissions.access === undefined
        ? []
        : [{ orgId, permissions, roles: this.#roles.known(roles) }];
    });
    const permissions = weakest(memberships.map((each) => each.permissions));
    const row = rows[0];
    const role = permissions.access;
    if (row === undefined || role === undefined) return undefined;
    const { id, email, name, hasPassword, groups } = row;
    const orgIds = memberships.map(({ orgId }) => orgId);
    const roles = [...new Set(memberships.flatMap((each) => each.roles))].sort();
    return { id, email, name, hasPassword, role, roles, permissions, orgIds, groups };
  }

  async logout(token: string): Promise<void> {
    await this.#pool.query("delete from sessions where token_sha256 = $1", [sha256(token)]);
  }

  /** Deletes sessions that are no longer valid. */
  async prune(): Promise<void> {
    await this.#pool.query(
      "delete from sessions where expires_at < now() or last_seen_at < now() - make_interval(days => $1)",
      [IDLE_DAYS],
    );
  }
}

/** Roles by name, as the audit log says them. */
const namesOf = (roles: readonly string[]) => [...roles].sort().join(", ");
