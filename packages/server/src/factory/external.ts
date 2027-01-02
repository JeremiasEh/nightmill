/**
 * `external` stages: nightmill asks another system, such as a change
 * management tool, and the system answers at the run's callback. Both are
 * signed with the stage's secret: HMAC-SHA256 over `<timestamp>.<body>`, with
 * the timestamp in Unix seconds, as `x-nightmill-timestamp` and
 * `x-nightmill-signature: sha256=<hex>`. See docs/factory-yaml.md#external-stages.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ExternalSystem } from "@nightmill/core";
import type { Secret } from "@nightmill/sdk";
import { z } from "zod";
import { ApprovalError, jiraApproval, serviceNowApproval } from "./approvals.js";

/** How far a signed answer's timestamp may be from now. */
export const EXTERNAL_TOLERANCE_SECONDS = 5 * 60;
export const TIMESTAMP_HEADER = "x-nightmill-timestamp";
export const SIGNATURE_HEADER = "x-nightmill-signature";

/** The signature of `body`, sent at `timestamp`. */
export function externalSignature(
  secret: string,
  timestamp: string,
  body: string | Buffer,
): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  return `sha256=${mac}`;
}

/** Whether `body` is signed with `secret`, at a time near enough to now. */
export function externallySigned(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  body: Buffer,
  now = Date.now(),
): boolean {
  if (timestamp === undefined || signature === undefined || !/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(now / 1000 - Number(timestamp)) > EXTERNAL_TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(externalSignature(secret, timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** What the other system answers. */
export const ExternalAnswer = z.strictObject({
  /** The run it answers, as the call said: a signed answer counts for that run only. */
  run: z.string().max(100),
  outcome: z.enum(["approved", "rejected"]),
  /** Why, as people read it: on a rejection, it goes back with the work. */
  comment: z.string().trim().max(4000).optional(),
  /** Who decided there, such as a person's name or a board. */
  by: z.string().trim().min(1).max(200).optional(),
  /** Where the decision is, such as the change record. */
  url: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
});
export type ExternalAnswer = z.infer<typeof ExternalAnswer>;

/** What nightmill sends: version 1. */
export interface ExternalRequest {
  type: "stage.waiting";
  version: 1;
  run: string;
  stage: string;
  attempt: number;
  project: string;
  ticket: { id: string; key: string; title: string; url: string | null; link: string };
  change: { branch: string; commit: string | null; pullRequest: string | null };
  settings: Record<string, unknown>;
  /** Where and until when to answer. */
  answer: { url: string; by: string };
}

/** Sends the request; says why it was not taken, if it was not. */
export async function sendExternal(
  url: string,
  secret: string,
  request: ExternalRequest,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<string | undefined> {
  const address = new URL(url);
  if (address.protocol !== "https:") return "the address must start with https://";
  const body = JSON.stringify(request);
  const timestamp = String(Math.floor(now / 1000));
  let response: Response;
  try {
    response = await fetcher(address, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "nightmill",
        [TIMESTAMP_HEADER]: timestamp,
        [SIGNATURE_HEADER]: externalSignature(secret, timestamp, body),
      },
      body,
      // Only the address the administrator gave: a redirect could lead anywhere.
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `${address.host} could not be reached: ${reason}`;
  }
  // Only the host: the rest of the address may hold a token.
  if (!response.ok) return `${address.host} answered ${response.status}`;
  return undefined;
}

/**
 * A test of an `external` stage's system, which changes nothing there: a
 * signed `stage.test` request to an address, which its receiver answers with
 * 2xx and otherwise ignores, or a read of Jira's project or of ServiceNow's
 * change requests. Says what it found, or throws why it failed.
 */
export async function testExternal(
  stage: string,
  system: ExternalSystem,
  secret: Secret,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<string> {
  switch (system.kind) {
    case "pipeline":
      throw new ApprovalError("a stage that starts the pipeline is tried on a ticket, not here");
    case "jira":
      return jiraApproval.probe(system, secret, fetcher);
    case "servicenow":
      return serviceNowApproval.probe(system, secret, fetcher);
    default: {
      const address = new URL(system.url);
      if (address.protocol !== "https:")
        throw new ApprovalError("the address must start with https://");
      const body = JSON.stringify({ type: "stage.test", version: 1, stage });
      const timestamp = String(Math.floor(now / 1000));
      let response: Response;
      try {
        response = await fetcher(address, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "nightmill",
            [TIMESTAMP_HEADER]: timestamp,
            [SIGNATURE_HEADER]: externalSignature(secret.reveal(), timestamp, body),
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ApprovalError(`${address.host} could not be reached: ${reason}`);
      }
      if (!response.ok) throw new ApprovalError(`${address.host} answered ${response.status}`);
      return `${address.host} took the signed test request (${response.status})`;
    }
  }
}

/** The feedback an answer gives the agent, as people's comments reach it. */
export function answerFeedback(stage: string, answer: Pick<ExternalAnswer, "comment" | "by">) {
  if (answer.comment === undefined || answer.comment === "") return [];
  const who = answer.by === undefined ? `\`${stage}\`` : `${answer.by}, at \`${stage}\``;
  return [{ author: who, body: answer.comment }];
}
