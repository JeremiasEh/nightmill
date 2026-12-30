import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

/** Letters and digits that are not mistaken for one another. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Long enough to type, read aloud, and finish in the browser. */
export const CLI_LOGIN_SECONDS = 600;
/** Pending at once, and from one address: who starts more, waits. */
const MAX_PENDING = 1000;
const MAX_PER_ADDRESS = 5;

export type CliLoginState =
  | { state: "pending" }
  | { state: "approved"; token: string; email: string }
  | { state: "denied" }
  | { state: "gone" };

/** Who confirmed: the person, and the groups their identity provider gave them at their login. */
export interface CliLoginApproval {
  userId: string;
  groups: readonly string[];
}

/** Makes the token for a confirmed sign-in; undefined if the person no longer has access. */
export type IssueCliToken = (
  approval: CliLoginApproval,
  name: string,
) => Promise<{ token: string; email: string } | undefined>;

/** Thrown when too many are pending. */
export class CliLoginsBusy extends Error {}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const normalized = (code: string) =>
  code
    .trim()
    .toUpperCase()
    .replace(/^([A-Z0-9]{4})([A-Z0-9]{4})$/, "$1-$2");

/**
 * Signing in a command line through the browser, as a device would: the
 * command line asks for a code, the person confirms it on nightmill's own
 * page while signed in, and the command line picks up a personal token with
 * the secret only it has. Kept in the database, so that any server may answer
 * each step; the token is made only when the command line picks it up.
 */
export class CliLogins {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async start(
    name: string,
    address: string,
  ): Promise<{ id: string; secret: string; code: string; expiresIn: number }> {
    await this.#sweep();
    const { rows } = await this.#pool.query<{ all: number; there: number }>(
      `select count(*)::int as all, count(*) filter (where address = $1)::int as there
       from cli_logins`,
      [address],
    );
    const counts = rows[0] ?? { all: 0, there: 0 };
    if (counts.all >= MAX_PENDING || counts.there >= MAX_PER_ADDRESS) {
      throw new CliLoginsBusy("too many sign-ins are pending; try again in a few minutes");
    }
    const id = randomBytes(16).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    for (;;) {
      let code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      code = `${code.slice(0, 4)}-${code.slice(4)}`;
      const inserted = await this.#pool.query(
        `insert into cli_logins (id, secret_sha256, code, name, address, expires_at)
         values ($1, $2, $3, $4, $5, now() + $6 * interval '1 second')
         on conflict (code) do nothing`,
        [id, sha256(secret), code, name, address, CLI_LOGIN_SECONDS],
      );
      if (inserted.rowCount === 1) return { id, secret, code, expiresIn: CLI_LOGIN_SECONDS };
    }
  }

  /** What is waiting for the person with this code, to show it before they confirm. */
  async find(
    code: string,
  ): Promise<{ name: string; address: string; expiresAt: Date } | undefined> {
    const { rows } = await this.#pool.query<{ name: string; address: string; expiresAt: Date }>(
      `select name, address, expires_at as "expiresAt" from cli_logins
       where code = $1 and outcome is null and expires_at > now()`,
      [normalized(code)],
    );
    return rows[0];
  }

  /** Decides a waiting sign-in, once. False if there is no such sign-in waiting. */
  async decide(code: string, decision: CliLoginApproval | "deny"): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `update cli_logins set outcome = $2, approved_by = $3, approved_groups = $4
       where code = $1 and outcome is null and expires_at > now()`,
      decision === "deny"
        ? [normalized(code), "denied", null, null]
        : [normalized(code), "approved", decision.userId, [...decision.groups]],
    );
    return rowCount === 1;
  }

  /**
   * What the command line gets: the token only once, and only with its
   * secret. It is made now, for the person who confirmed, as they are now.
   */
  async poll(id: string, secret: string, issue: IssueCliToken): Promise<CliLoginState> {
    const { rows } = await this.#pool.query<{ secret: string; outcome: string | null }>(
      `select secret_sha256 as secret, outcome from cli_logins
       where id = $1 and expires_at > now()`,
      [id],
    );
    const row = rows[0];
    if (row === undefined) return { state: "gone" };
    const given = Buffer.from(sha256(secret), "hex");
    if (!timingSafeEqual(given, Buffer.from(row.secret, "hex"))) return { state: "gone" };
    if (row.outcome === null) return { state: "pending" };
    // Taken by one poll only, on whichever server.
    const { rows: taken } = await this.#pool.query<{
      outcome: string;
      name: string;
      userId: string | null;
      groups: string[] | null;
    }>(
      `delete from cli_logins where id = $1
       returning outcome, name, approved_by as "userId", approved_groups as groups`,
      [id],
    );
    const done = taken[0];
    if (done === undefined) return { state: "gone" };
    if (done.outcome !== "approved" || done.userId === null) return { state: "denied" };
    const issued = await issue({ userId: done.userId, groups: done.groups ?? [] }, done.name);
    return issued === undefined ? { state: "gone" } : { state: "approved", ...issued };
  }

  async #sweep(): Promise<void> {
    await this.#pool.query("delete from cli_logins where expires_at <= now()");
  }
}
