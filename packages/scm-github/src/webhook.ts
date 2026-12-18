import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Secret,
  type WebhookDelivery,
  type WebhookEvent,
  WebhookRefused,
} from "@nightmill/sdk";

/**
 * Reads a delivery of GitHub's webhooks: checks `X-Hub-Signature-256`, the
 * HMAC-SHA256 of the body with the webhook's secret, then names the
 * repository it is about.
 */
export function readGitHubDelivery(
  delivery: WebhookDelivery,
  secret: Secret,
  host: string,
): WebhookEvent {
  // Anyone could sign with an empty secret.
  if (secret.reveal().trim() === "") {
    throw new WebhookRefused("the webhook secret for GitHub is empty");
  }
  const signature = delivery.headers["x-hub-signature-256"] ?? "";
  const expected = `sha256=${createHmac("sha256", secret.reveal()).update(delivery.body).digest("hex")}`;
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, Buffer.from(expected))) {
    throw new WebhookRefused("the signature does not match the webhook's secret");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(delivery.body.toString("utf8"));
  } catch {
    throw new WebhookRefused("the delivery is not JSON");
  }
  const repository = (payload as { repository?: { full_name?: unknown } } | null)?.repository;
  const path = repository?.full_name;
  return { repos: typeof path === "string" && path.includes("/") ? [{ host, path }] : [] };
}
