/** Waits shorter than this are rounded up, longer ones down: a host's clock or header may be off. */
const SHORTEST_MS = 30_000;
const LONGEST_MS = 60 * 60_000;

/**
 * A code host or tracker said that nightmill asks too often. Plugins throw
 * it, so that nightmill leaves the host alone until `until`, on every server.
 */
export class RateLimitedError extends Error {
  readonly until: Date;

  constructor(message: string, until: Date) {
    super(message);
    this.name = "RateLimitedError";
    this.until = until;
  }
}

export function isRateLimited(error: unknown): error is RateLimitedError {
  return (
    error instanceof RateLimitedError || (error as Error | undefined)?.name === "RateLimitedError"
  );
}

/** A reset time as hosts give it: seconds from now, seconds or milliseconds since 1970, or an HTTP date. */
function resetAt(value: string | null, now: number): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const number = Number(value);
  if (Number.isFinite(number)) {
    if (number > 1e12) return number;
    if (number > 1e9) return number * 1000;
    return now + number * 1000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : date;
}

/**
 * When the host lets nightmill ask again, if its answer says that it asks too
 * often: 429, or 403 with no requests left or a `Retry-After` (as GitHub's
 * secondary limits do). Undefined for any other answer.
 */
export function rateLimitedUntil(
  status: number,
  headers: Headers,
  now = Date.now(),
): Date | undefined {
  const retryAfter = headers.get("retry-after");
  const remaining = headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining");
  const limited = status === 429 || (status === 403 && (remaining === "0" || retryAfter !== null));
  if (!limited) return undefined;
  const at =
    resetAt(retryAfter, now) ??
    resetAt(headers.get("x-ratelimit-reset") ?? headers.get("ratelimit-reset"), now) ??
    resetAt(headers.get("x-ratelimit-requests-reset"), now) ??
    now + 60_000;
  return new Date(Math.min(now + LONGEST_MS, Math.max(now + SHORTEST_MS, at)));
}
