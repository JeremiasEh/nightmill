import { describe, expect, it } from "vitest";
import {
  APP_EVENTS,
  appManifest,
  convertManifest,
  newAppUrl,
  reachableFromGitHub,
} from "./manifest.js";

describe("GitHub App manifest", () => {
  it.each([
    ["https://mill.example.com", true],
    ["https://203.0.113.7:8443", true],
    ["http://mill.example.com", false],
    ["https://localhost:7080", false],
    ["https://nightmill", false],
    ["https://mill.local", false],
    ["https://mill.corp.internal", false],
    ["https://192.168.1.20", false],
    ["https://10.0.0.5", false],
    ["https://172.20.0.2", false],
    ["https://127.0.0.1", false],
    ["https://[::1]:7080", false],
    ["https://[fd00::1]", false],
  ])("tells whether GitHub can reach %s", (url, reachable) => {
    expect(reachableFromGitHub(url)).toBe(reachable);
  });

  it("points GitHub back at nightmill, with webhooks if GitHub can reach it, never workflows", () => {
    const manifest = appManifest({ publicUrl: "https://mill.example.com", name: "nightmill-x" });
    expect(manifest).toMatchObject({
      url: "https://mill.example.com/",
      redirect_url: "https://mill.example.com/api/v1/setup/github/callback",
      setup_url: "https://mill.example.com/setup?github=installed",
      hook_attributes: { url: "https://mill.example.com/api/v1/hooks/github", active: true },
      default_events: APP_EVENTS,
      public: false,
    });
    const local = appManifest({ publicUrl: "http://localhost:7080", name: "nightmill-x" });
    expect(local).toMatchObject({ hook_attributes: { active: false }, default_events: [] });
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
            webhook_secret: "whsec",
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
      webhookSecret: "whsec",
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
