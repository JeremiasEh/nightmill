import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { Secret } from "./secret.js";

describe("Secret", () => {
  const secret = new Secret("sk-very-secret-value");

  it("reveals the value only on request", () => {
    expect(secret.reveal()).toBe("sk-very-secret-value");
  });

  it("is redacted in strings, JSON and inspection", () => {
    expect(String(secret)).toBe("[redacted]");
    expect(`${secret}`).toBe("[redacted]");
    expect(JSON.stringify({ key: secret })).toBe('{"key":"[redacted]"}');
    expect(inspect({ key: secret })).not.toContain("very-secret");
    expect(inspect(secret)).toBe("Secret([redacted])");
  });

  it("has no enumerable properties that carry the value", () => {
    expect(Object.keys(secret)).toEqual([]);
    expect({ ...secret }).toEqual({});
  });

  it("rejects an empty value", () => {
    expect(() => new Secret("")).toThrow("must not be empty");
  });
});
