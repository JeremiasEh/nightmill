import { createHmac, generateKeyPairSync } from "node:crypto";
import { Secret, WebhookRefused } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { GitHubAppHost } from "./github.js";
import { readGitHubDelivery } from "./webhook.js";

const secret = new Secret("It's a Secret to Everybody");
const sign = (body: string, key = secret.reveal()) =>
  `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
const delivery = (body: string, signature = sign(body)) => ({
  headers: { "x-hub-signature-256": signature, "x-github-event": "pull_request_review" },
  body: Buffer.from(body),
});

describe("GitHub's webhook deliveries", () => {
  it("checks the signature as GitHub documents it", () => {
    // GitHub's own example: secret, payload and signature from its documentation.
    expect(sign("Hello, World!")).toBe(
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
  });

  it("names the repository a delivery is about", () => {
    const body = JSON.stringify({ action: "submitted", repository: { full_name: "acme/shop" } });
    expect(readGitHubDelivery(delivery(body), secret, "github.com")).toEqual({
      repos: [{ host: "github.com", path: "acme/shop" }],
    });
    expect(
      readGitHubDelivery(delivery('{"zen":"Keep it logically awesome."}'), secret, "github.com"),
    ).toEqual({
      repos: [],
    });
  });

  it.each([
    ["no signature", ""],
    ["another secret", sign("{}", "other")],
    ["a signature of another body", sign('{"a":1}')],
    ["SHA-1", "sha1=0123"],
  ])("refuses a delivery with %s", (_, signature) => {
    expect(() => readGitHubDelivery(delivery("{}", signature), secret, "github.com")).toThrow(
      WebhookRefused,
    );
  });

  it("refuses all deliveries while no secret is set", async () => {
    const host = (webhookSecret?: () => Promise<Secret>) =>
      new GitHubAppHost({
        appId: "1",
        privateKey: new Secret(
          generateKeyPairSync("rsa", { modulusLength: 2048 })
            .privateKey.export({ type: "pkcs8", format: "pem" })
            .toString(),
        ),
        apiUrl: "https://api.github.com",
        host: "github.com",
        ...(webhookSecret ? { webhookSecret } : {}),
      });
    const missing = async () => {
      throw new Error("no secret github_webhook_secret");
    };
    await expect(host(missing).readWebhook(delivery("{}"))).rejects.toThrow("no webhook secret");
    await expect(host().readWebhook(delivery("{}"))).rejects.toThrow(WebhookRefused);
    const empty = new Secret(" \n");
    await expect(
      host(async () => empty).readWebhook(delivery("{}", sign("{}", " \n"))),
    ).rejects.toThrow("empty");
    await expect(host(async () => secret).readWebhook(delivery("{}"))).resolves.toEqual({
      repos: [],
    });
  });
});
