import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Secret,
  type WebhookDelivery,
  type WebhookEvent,
  WebhookRefused,
} from "@nightmill/sdk";
import { BITBUCKET_HOST } from "./api.js";

/**
 * Reads a delivery of Bitbucket's webhooks: Bitbucket signs the body with
 * the webhook's secret, HMAC-SHA256 in `X-Hub-Signature`. Then names the
 * repository it is about.
 */
export function readBitbucketDelivery(delivery: WebhookDelivery, secret: Secret): WebhookEvent {
  const key = secret.reveal().trim();
  // Anyone could sign with an empty key.
  if (key === "") throw new WebhookRefused("the webhook secret for Bitbucket is empty");
  const given = delivery.headers["x-hub-signature"] ?? "";
  const expected = `sha256=${createHmac("sha256", key).update(delivery.body).digest("hex")}`;
  if (
    given.length !== expected.length ||
    !timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  ) {
    throw new WebhookRefused("the signature does not match the webhook's secret");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(delivery.body.toString("utf8"));
  } catch {
    throw new WebhookRefused("the delivery is not JSON");
  }
  const name = (payload as { repository?: { full_name?: unknown } } | null)?.repository?.full_name;
  return {
    repos:
      typeof name === "string" && /^[\w.-]+\/[\w.-]+$/.test(name)
        ? [{ host: BITBUCKET_HOST, path: name }]
        : [],
  };
}
