import { describe, expect, it } from "vitest";
import { compareVersions, UpdateCheck } from "./updates.js";

const answering =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const NOW = () => new Date("2026-12-19T12:00:00Z");

describe("compareVersions", () => {
  it.each([
    ["0.4.0", "0.3.0", 1],
    ["0.3.0", "0.3.0", 0],
    ["0.10.0", "0.9.9", 1],
    ["1.0.0", "1.0.1", -1],
  ])("%s against %s", (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected);
  });

  it("does not compare what is not a release", () => {
    expect(compareVersions("0.4.0", "dev")).toBeUndefined();
    expect(compareVersions("0.4.0-rc.1", "0.3.0")).toBeUndefined();
  });
});

describe("UpdateCheck", () => {
  it("tells of a newer release, with a link it makes itself", async () => {
    const check = new UpdateCheck({
      enabled: true,
      current: "0.3.0",
      now: NOW,
      fetch: answering(200, {
        tag_name: "v0.4.0",
        published_at: "2027-01-10T09:00:00Z",
        html_url: "https://evil.example.com/",
      }),
    });
    await check.check();
    expect(check.status()).toEqual({
      enabled: true,
      current: "0.3.0",
      latest: {
        version: "0.4.0",
        url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.4.0",
        publishedAt: "2027-01-10T09:00:00Z",
      },
      available: true,
      checkedAt: "2026-12-19T12:00:00.000Z",
      error: null,
    });
  });

  it("is quiet for the same version, and for a build that is no release", async () => {
    for (const current of ["0.4.0", "dev"]) {
      const check = new UpdateCheck({
        enabled: true,
        current,
        fetch: answering(200, { tag_name: "v0.4.0" }),
      });
      await check.check();
      expect(check.status()).toMatchObject({ available: false, latest: { version: "0.4.0" } });
    }
  });

  it.each([
    ["a failed request", answering(503, "busy"), "GitHub answered 503"],
    [
      "an odd tag",
      answering(200, { tag_name: "v0.4.0/../../x" }),
      "GitHub's answer has no release version",
    ],
    ["no JSON", answering(200, "<html>"), expect.any(String)],
    [
      "a network error",
      (async () => {
        throw new Error("offline");
      }) as typeof fetch,
      "offline",
    ],
  ])("says why it cannot know, after %s, and keeps what it knew", async (_name, failing, error) => {
    let fetcher: typeof fetch = answering(200, { tag_name: "v0.4.0" });
    const check = new UpdateCheck({
      enabled: true,
      current: "0.3.0",
      fetch: (...args) => fetcher(...args),
    });
    await check.check();
    fetcher = failing;
    await check.check();
    expect(check.status()).toMatchObject({ available: true, latest: { version: "0.4.0" }, error });
  });

  it("asks nothing when switched off", async () => {
    let asked = false;
    const check = new UpdateCheck({
      enabled: false,
      current: "0.3.0",
      fetch: async () => {
        asked = true;
        return new Response("{}");
      },
    });
    check.start();
    check.stop();
    expect(asked).toBe(false);
    expect(check.status()).toMatchObject({ enabled: false, latest: null, available: false });
  });
});
