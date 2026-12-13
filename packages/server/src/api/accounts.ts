import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { generatePassword, hashPassword, verifyPassword } from "./passwords.js";

/** Someone who is logged in. Until there are more roles, every account is an admin. */
export interface Account {
  id: string;
  email: string;
  name: string;
  /** Organizations the account is an admin of. */
  orgIds: string[];
}

export class AccountError extends Error {}
/** Too many passwords are being checked already, or were wrong. */
export class BusyError extends Error {}

const ADMIN = "admin";
const SESSION_DAYS = 30;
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
 * Local accounts and their sessions. Accounts are made on the command line
 * only. nightmill picks the first password; people can change it.
 */
export class Accounts {
  readonly #pool: Pool;
  #checks = 0;
  /** When the last wrong passwords for an address came, oldest first. */
  readonly #failures = new Map<string, number[]>();
  /** Checked when the account does not exist, so that the answer takes equally long. */
  #decoy: Promise<string> | undefined;

  constructor(pool: Pool) {
    this.#pool = pool;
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

  /** Creates an admin of the instance's organization; returns the password, which is not kept. */
  async add(email: string, name?: string): Promise<string> {
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new AccountError(`not an e-mail address: ${email}`);
    const password = generatePassword();
    const hash = await hashPassword(password);
    await this.#transaction(async (client) => {
      const org = await client.query("select id from organizations where slug = 'default'");
      if (org.rows.length === 0) throw new AccountError("start the nightmill server once first");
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
      await client.query(
        "insert into memberships (org_id, user_id, role) values ($1, $2, $3) on conflict do nothing",
        [org.rows[0].id, user.rows[0].id, ADMIN],
      );
    });
    return password;
  }

  async list(): Promise<{ email: string; name: string; lastSeenAt: Date | null }[]> {
    const { rows } = await this.#pool.query(
      `select u.email, u.display_name as name,
         (select max(s.last_seen_at) from sessions s where s.user_id = u.id) as "lastSeenAt"
       from users u join user_passwords p on p.user_id = u.id order by lower(u.email)`,
    );
    return rows;
  }

  async #find(client: PoolClient, email: string): Promise<string> {
    const { rows } = await client.query(
      `select u.id from users u join user_passwords p on p.user_id = u.id
       where lower(u.email) = lower($1) for update of p`,
      [email],
    );
    if (rows.length === 0) throw new AccountError(`no account ${email}`);
    return rows[0].id;
  }

  /** Sets a new password and logs the account out everywhere. */
  async resetPassword(email: string): Promise<string> {
    const password = generatePassword();
    const hash = await hashPassword(password);
    await this.#transaction(async (client) => {
      const id = await this.#find(client, email);
      await client.query(
        "update user_passwords set hash = $2, updated_at = now() where user_id = $1",
        [id, hash],
      );
      await client.query("delete from sessions where user_id = $1", [id]);
    });
    return password;
  }

  /** Takes away all access. The user stays, because the history of tickets names it. */
  async remove(email: string): Promise<void> {
    await this.#transaction(async (client) => {
      const id = await this.#find(client, email);
      await client.query("delete from sessions where user_id = $1", [id]);
      await client.query("delete from user_passwords where user_id = $1", [id]);
      await client.query("delete from memberships where user_id = $1", [id]);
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
      return true;
    });
  }

  /** Who a session belongs to, if it is valid. */
  async authenticate(token: string): Promise<Account | undefined> {
    const hash = sha256(token);
    const { rows } = await this.#pool.query<Account & { stale: boolean }>(
      `select u.id, u.email, u.display_name as name, array_agg(m.org_id::text) as "orgIds",
         s.last_seen_at < now() - interval '5 minutes' as stale
       from sessions s
       join users u on u.id = s.user_id
       join memberships m on m.user_id = u.id and m.role = $2
       where s.token_sha256 = $1 and s.expires_at > now()
         and s.last_seen_at > now() - make_interval(days => $3)
       group by u.id, s.token_sha256`,
      [hash, ADMIN, IDLE_DAYS],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const { stale, ...account } = row;
    if (stale) {
      await this.#pool.query("update sessions set last_seen_at = now() where token_sha256 = $1", [
        hash,
      ]);
    }
    return account;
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
