import { describe, expect, it } from "vitest";
import { appManifest, convertManifest, newAppUrl } from "./manifest.js";

describe("GitHub App manifest", () => {
  it("points GitHub back at nightmill, without webhooks or workflows", () => {
    const manifest = appManifest({ publicUrl: "https://mill.example.com", name: "nightmill-x" });
    expect(manifest).toMatchObject({
      url: "https://mill.example.com/",
      redirect_url: "https://mill.example.com/api/v1/setup/github/callback",
      setup_url: "https://mill.example.com/setup?github=installed",
      hook_attributes: { url: "https://mill.example.com/api/v1/github/events", active: false },
      public: false,
    });
    expect(Object.keys(manifest.default_permissions as object)).not.toContain("workflows");
    expect(newAppUrl({ host: "github.com", state: "s t" })).toBe(
      "https://github.com/settings/apps/new?state=s+t",
    );
  });

  it("exchanges the code for the app", async () => {
    const asked: string[] = [];
    const app = await convertManifest({
      apiUrl: "https://api.github.com",
      code: "abc123",
      fetch: (async (url: string, init: RequestInit) => {
        asked.push(`${init.method} ${url}`);
        return new Response(
          JSON.stringify({
            id: 7,
            slug: "nm",
            pem: "KEY",
            html_url: "https://github.com/apps/nm",
            owner: { login: "acme" },
            client_secret: "unused",
          }),
        );
      }) as typeof fetch,
    });
    expect(asked).toEqual(["POST https://api.github.com/app-manifests/abc123/conversions"]);
    expect(app).toEqual({
      id: 7,
      slug: "nm",
      pem: "KEY",
      htmlUrl: "https://github.com/apps/nm",
      owner: "acme",
    });
  });

  it("refuses bad codes and incomplete or failed answers", async () => {
    const answer = (status: number, body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const convert = (code: string, respond: typeof globalThis.fetch) =>
      convertManifest({ apiUrl: "https://api.github.com", code, fetch: respond });
    await expect(convert("../x", answer(200, {}))).rejects.toThrow(/no valid code/);
    await expect(convert("abc", answer(404, { message: "Not Found" }))).rejects.toThrow(
      /did not create the app: Not Found/,
    );
    await expect(convert("abc", answer(200, { id: 1, slug: "s" }))).rejects.toThrow(/incomplete/);
  });
});
