import { createHash, timingSafeEqual } from "node:crypto";
import {
  type Secret,
  type WebhookDelivery,
  type WebhookEvent,
  WebhookRefused,
} from "@nightmill/sdk";

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * Reads a delivery of GitLab's webhooks: GitLab sends the webhook's secret
 * token as it is in `X-Gitlab-Token`. Then names the project it is about.
 */
export function readGitLabDelivery(
  delivery: WebhookDelivery,
  secret: Secret,
  host: string,
): WebhookEvent {
  const expected = secret.reveal().trim();
  // Anyone could send an empty token.
  if (expected === "") throw new WebhookRefused("the webhook secret for GitLab is empty");
  // Compared as digests, which have the same length, so that the time says nothing.
  const given = delivery.headers["x-gitlab-token"] ?? "";
  if (!timingSafeEqual(digest(given), digest(expected))) {
    throw new WebhookRefused("the token does not match the webhook's secret");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(delivery.body.toString("utf8"));
  } catch {
    throw new WebhookRefused("the delivery is not JSON");
  }
  const project = (payload as { project?: { path_with_namespace?: unknown } } | null)?.project;
  const path = project?.path_with_namespace;
  return { repos: typeof path === "string" && path.includes("/") ? [{ host, path }] : [] };
}
