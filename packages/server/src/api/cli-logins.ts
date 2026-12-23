import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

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

interface Pending {
  id: string;
  /** SHA-256 of what only the command line knows. */
  secret: Buffer;
  /** What the person compares and types: such as `KDPQ-7XMR`. */
  code: string;
  /** The computer, as the command line names it. */
  name: string;
  /** Where it was started from. */
  address: string;
  expires: number;
  outcome?: { token: string; email: string } | "denied";
  /** Being decided: its token is made. */
  claimed?: true;
}

/** Thrown when too many are pending. */
export class CliLoginsBusy extends Error {}

const sha256 = (text: string) => createHash("sha256").update(text).digest();

/**
 * Signing in a command line through the browser, as a device would: the
 * command line asks for a code, the person confirms it on nightmill's own
 * page while logged in, and the command line picks up a personal token with
 * the secret only it has. Kept in memory: one server, and ten minutes each.
 */
export class CliLogins {
  readonly #byId = new Map<string, Pending>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  start(
    name: string,
    address: string,
  ): { id: string; secret: string; code: string; expiresIn: number } {
    this.#sweep();
    const fromThere = [...this.#byId.values()].filter((each) => each.address === address);
    if (this.#byId.size >= MAX_PENDING || fromThere.length >= MAX_PER_ADDRESS) {
      throw new CliLoginsBusy("too many sign-ins are pending; try again in a few minutes");
    }
    const id = randomBytes(16).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    let code = "";
    do {
      code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      code = `${code.slice(0, 4)}-${code.slice(4)}`;
    } while (this.#byCode(code) !== undefined);
    this.#byId.set(id, {
      id,
      secret: sha256(secret),
      code,
      name,
      address,
      expires: this.#now() + CLI_LOGIN_SECONDS * 1000,
    });
    return { id, secret, code, expiresIn: CLI_LOGIN_SECONDS };
  }

  /** What is waiting for the person with this code, to show it before they confirm. */
  find(code: string): { name: string; address: string; expiresAt: Date } | undefined {
    this.#sweep();
    const pending = this.#byCode(code);
    if (pending === undefined || pending.outcome !== undefined || pending.claimed) return undefined;
    return { name: pending.name, address: pending.address, expiresAt: new Date(pending.expires) };
  }

  /**
   * Decides a waiting sign-in: `token` makes the token, once, if it is still
   * waiting. False if there is no such sign-in waiting.
   */
  async decide(
    code: string,
    decision: { approve: (name: string) => Promise<{ token: string; email: string }> } | "deny",
  ): Promise<boolean> {
    this.#sweep();
    const pending = this.#byCode(code);
    if (pending === undefined || pending.outcome !== undefined || pending.claimed) return false;
    if (decision === "deny") {
      pending.outcome = "denied";
      return true;
    }
    // Claimed before the token is made, so that two confirmations make one.
    pending.claimed = true;
    try {
      pending.outcome = await decision.approve(pending.name);
    } finally {
      delete pending.claimed;
    }
    return true;
  }

  /** What the command line gets: the token only once, and only with its secret. */
  poll(id: string, secret: string): CliLoginState {
    this.#sweep();
    const pending = this.#byId.get(id);
    if (pending === undefined) return { state: "gone" };
    const given = sha256(secret);
    if (!timingSafeEqual(given, pending.secret)) return { state: "gone" };
    const { outcome } = pending;
    if (outcome === undefined) return { state: "pending" };
    this.#byId.delete(id);
    return outcome === "denied" ? { state: "denied" } : { state: "approved", ...outcome };
  }

  #byCode(code: string): Pending | undefined {
    const wanted = code
      .trim()
      .toUpperCase()
      .replace(/^([A-Z0-9]{4})([A-Z0-9]{4})$/, "$1-$2");
    for (const pending of this.#byId.values()) if (pending.code === wanted) return pending;
    return undefined;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, pending] of this.#byId) if (pending.expires <= now) this.#byId.delete(id);
  }
}
