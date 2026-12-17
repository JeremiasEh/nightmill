import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Logger } from "@nightmill/sdk";

/** Without 0, 1, I and O, which are mistaken for each other. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** 24 characters of 32: 120 bits. */
const LENGTH = 24;
/**
 * Wrong codes per hour that are answered as such and logged; more get "busy".
 * The code cannot be guessed, so this only keeps the log readable. The right
 * code always works: a stranger must not be able to lock out the administrator.
 */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 3600 * 1000;

export class SetupCodeError extends Error {
  constructor(
    message: string,
    readonly code: "wrong" | "busy",
  ) {
    super(message);
  }
}

const digest = (code: string) => createHash("sha256").update(normalize(code)).digest();
/** As people copy or type it: any case, with or without dashes and spaces. */
const normalize = (code: string) => code.toUpperCase().replace(/[\s-]/g, "");

/** A new code, in groups of four: `ABCD-EFGH-…`. */
export function generateSetupCode(): string {
  const bytes = randomBytes(LENGTH);
  // 256 is a multiple of 32, so every character is equally likely.
  const characters = [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
  return characters.match(/.{4}/g)?.join("-") ?? characters;
}

/**
 * The one-time code that lets someone create the first administrator. Only
 * whoever can read the server's log has it, so a stranger who reaches the
 * page first cannot claim the instance.
 */
export class SetupCode {
  #digest: Buffer | undefined;
  #failures: number[] = [];

  /** Makes a code and logs where to use it. */
  start(publicUrl: string, logger: Logger): void {
    const code = generateSetupCode();
    this.#digest = digest(code);
    // In the fragment: the browser does not send it on, so it is in no other log.
    const link = new URL(`/#setup=${code}`, publicUrl).href;
    logger.info(`nightmill has no administrator yet: open ${link} to set it up`, {
      setupCode: code,
    });
  }

  get active(): boolean {
    return this.#digest !== undefined;
  }

  /** Throws unless `code` is the code. */
  check(code: string): void {
    if (this.#digest !== undefined && timingSafeEqual(digest(code), this.#digest)) return;
    const now = Date.now();
    this.#failures = this.#failures.filter((time) => now - time < FAILURE_WINDOW_MS);
    if (this.#failures.length >= MAX_FAILURES) {
      throw new SetupCodeError("too many wrong setup codes; try again later", "busy");
    }
    this.#failures.push(now);
    throw new SetupCodeError("wrong setup code", "wrong");
  }

  /** Once the first administrator exists. */
  end(): void {
    this.#digest = undefined;
  }
}
