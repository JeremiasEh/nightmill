import { describe, expect, it } from "vitest";
import { redirectUriAllowed, redirectUriMatches, tokenNameFor } from "./oauth.js";

describe("OAuth for assistants", () => {
  it("lets apps go back only to safe addresses", () => {
    for (const uri of [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://localhost:33418/callback",
      "http://127.0.0.1:5000/cb",
      "http://[::1]:5000/cb",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
    ]) {
      expect(redirectUriAllowed(uri), uri).toBe(true);
    }
    for (const uri of [
      "http://evil.example/callback",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "https://example.com/cb#fragment",
      "https://user:pass@example.com/cb",
      "not a url",
    ]) {
      expect(redirectUriAllowed(uri), uri).toBe(false);
    }
  });

  it("matches the registered address, on the computer itself with any port", () => {
    const registered = ["http://localhost:33418/callback", "https://app.example/cb"];
    expect(redirectUriMatches("http://localhost:51000/callback", registered)).toBe(true);
    expect(redirectUriMatches("http://localhost:51000/other", registered)).toBe(false);
    expect(redirectUriMatches("http://127.0.0.1:33418/callback", registered)).toBe(false);
    expect(redirectUriMatches("https://app.example/cb", registered)).toBe(true);
    expect(redirectUriMatches("https://app.example:444/cb", registered)).toBe(false);
  });

  it("names an app's token by the app and the computer", () => {
    const one = tokenNameFor("Claude Code", "nmc_a");
    expect(one).toMatch(/^mcp\.claude-code\.[0-9a-f]{6}$/);
    expect(tokenNameFor("Claude Code", "nmc_b")).not.toBe(one);
    expect(tokenNameFor("🤖🤖", "nmc_a")).toMatch(/^mcp\.app\.[0-9a-f]{6}$/);
    expect(tokenNameFor("x".repeat(200), "nmc_a").length).toBeLessThanOrEqual(63);
  });
});
