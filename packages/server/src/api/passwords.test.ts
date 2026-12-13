import { describe, expect, it } from "vitest";
import { generatePassword, hashPassword, verifyPassword } from "./passwords.js";

describe("passwords", () => {
  it("accepts the right one only, and salts", async () => {
    const password = generatePassword();
    expect(password).toMatch(/^([0-9a-z]{5}-){4}[0-9a-z]{5}$/);
    expect(generatePassword()).not.toBe(password);
    const hash = await hashPassword(password);
    expect(hash).not.toContain(password);
    expect(await hashPassword(password)).not.toBe(hash);
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword(`${password}x`, hash)).toBe(false);
    await expect(verifyPassword(password, "md5$x")).rejects.toThrow(/unknown password hash/);
  });
});
