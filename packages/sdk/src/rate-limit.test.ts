import { describe, expect, it } from "vitest";
import { isRateLimited, RateLimitedError, rateLimitedUntil } from "./rate-limit.js";

describe("rate limits", () => {
  const now = Date.parse("2026-12-28T01:00:00Z");
  const at = (status: number, headers: Record<string, string>) =>
    rateLimitedUntil(status, new Headers(headers), now)?.getTime();

  it("reads when to ask again, as each host says it", () => {
    // Seconds to wait.
    expect(at(429, { "retry-after": "120" })).toBe(now + 120_000);
    // An HTTP date.
    expect(at(429, { "retry-after": new Date(now + 300_000).toUTCString() })).toBe(now + 300_000);
    // GitHub's primary limit: 403, none left, reset in seconds since 1970.
    expect(
      at(403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String((now + 600_000) / 1000),
      }),
    ).toBe(now + 600_000);
    // GitHub's secondary limits: 403 with Retry-After.
    expect(at(403, { "retry-after": "60" })).toBe(now + 60_000);
    // GitLab.
    expect(at(429, { "ratelimit-reset": String((now + 90_000) / 1000) })).toBe(now + 90_000);
    // Linear, in milliseconds.
    expect(at(429, { "x-ratelimit-requests-reset": String(now + 240_000) })).toBe(now + 240_000);
    // Nothing said: a minute.
    expect(at(429, {})).toBe(now + 60_000);
  });

  it("waits at least half a minute and at most an hour", () => {
    expect(at(429, { "retry-after": "1" })).toBe(now + 30_000);
    expect(at(429, { "retry-after": "86400" })).toBe(now + 3_600_000);
  });

  it("takes other answers for what they are", () => {
    expect(at(403, { "x-ratelimit-remaining": "17" })).toBeUndefined();
    expect(at(403, {})).toBeUndefined();
    expect(at(500, { "retry-after": "5" })).toBeUndefined();
    expect(at(200, {})).toBeUndefined();
  });

  it("is known also across copies of the SDK", () => {
    const error = new RateLimitedError("wait", new Date(now));
    expect(isRateLimited(error)).toBe(true);
    expect(isRateLimited(Object.assign(new Error("wait"), { name: "RateLimitedError" }))).toBe(
      true,
    );
    expect(isRateLimited(new Error("other"))).toBe(false);
    expect(isRateLimited(undefined)).toBe(false);
  });
});
