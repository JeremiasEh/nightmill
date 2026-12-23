import { describe, expect, it } from "vitest";
import { CLI_LOGIN_SECONDS, CliLogins, CliLoginsBusy } from "./cli-logins.js";

describe("signing in a command line", () => {
  const approve = (token: string) => ({
    approve: async () => ({ token, email: "ada@example.com" }),
  });

  it("gives the token once, to the secret, for the code typed either way", async () => {
    const logins = new CliLogins();
    const { id, secret, code } = logins.start("cli-box", "10.0.0.1");
    expect(logins.poll(id, secret)).toEqual({ state: "pending" });
    expect(logins.find(code.replace("-", "").toLowerCase())).toMatchObject({ name: "cli-box" });
    expect(await logins.decide(code, approve("nmt_1"))).toBe(true);
    expect(await logins.decide(code, approve("nmt_2"))).toBe(false);
    expect(logins.poll(id, "wrong")).toEqual({ state: "gone" });
    expect(logins.poll(id, secret)).toEqual({
      state: "approved",
      token: "nmt_1",
      email: "ada@example.com",
    });
    expect(logins.poll(id, secret)).toEqual({ state: "gone" });
  });

  it("waits while the token is made, and again if making it fails", async () => {
    const logins = new CliLogins();
    const { id, secret, code } = logins.start("cli-box", "10.0.0.1");
    let release: () => void = () => {};
    const deciding = logins.decide(code, {
      approve: () =>
        new Promise((resolve) => {
          release = () => resolve({ token: "nmt_1", email: "a@example.com" });
        }),
    });
    expect(logins.poll(id, secret)).toEqual({ state: "pending" });
    expect(await logins.decide(code, "deny")).toBe(false);
    release();
    await deciding;
    expect(logins.poll(id, secret).state).toBe("approved");

    const other = logins.start("cli-box", "10.0.0.1");
    await expect(
      logins.decide(other.code, { approve: async () => Promise.reject(new Error("no")) }),
    ).rejects.toThrow("no");
    expect(logins.find(other.code)).toBeDefined();
  });

  it("ends after ten minutes, and limits how many wait", async () => {
    let now = 0;
    const logins = new CliLogins(() => now);
    const { id, secret, code } = logins.start("cli-box", "10.0.0.1");
    now += CLI_LOGIN_SECONDS * 1000;
    expect(logins.find(code)).toBeUndefined();
    expect(await logins.decide(code, approve("nmt_1"))).toBe(false);
    expect(logins.poll(id, secret)).toEqual({ state: "gone" });
    for (let each = 0; each < 5; each++) logins.start("cli-box", "10.0.0.2");
    expect(() => logins.start("cli-box", "10.0.0.2")).toThrow(CliLoginsBusy);
    expect(() => logins.start("cli-box", "10.0.0.3")).not.toThrow();
  });
});
