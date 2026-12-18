import { type WebhookDelivery, WebhookRefused } from "@nightmill/sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./server.js";

describe("webhook deliveries", () => {
  let app: FastifyInstance;
  const taken: { scm: string; delivery: WebhookDelivery }[] = [];
  const warnings: unknown[] = [];

  beforeAll(async () => {
    app = await createApi({
      accounts: { needsAdmin: async () => false },
      publicUrl: "https://mill.example.com",
      logger: {
        debug() {},
        info() {},
        warn: (...args: unknown[]) => warnings.push(args),
        error() {},
      },
      webhook: async (scm: string, delivery: WebhookDelivery) => {
        if (scm !== "github") return false;
        if (delivery.headers["x-hub-signature-256"] !== "good")
          throw new WebhookRefused("wrong signature");
        taken.push({ scm, delivery });
        return true;
      },
    } as never);
  });
  afterAll(async () => {
    await app?.close();
  });

  const deliver = (scm: string, body: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: `/api/v1/hooks/${scm}`,
      headers: { host: "mill.example.com", "content-type": "application/json", ...headers },
      payload: body,
    });

  it("passes on the body as it came, without a login", async () => {
    // Spaces and order as sent: the signature is over these bytes.
    const body = '{ "zen":  "Design for failure.", "a": 1 }';
    const answer = await deliver("github", body, {
      "x-hub-signature-256": "good",
      "x-github-event": "ping",
    });
    expect(answer.statusCode).toBe(202);
    expect(taken.at(-1)?.delivery.body.toString()).toBe(body);
    expect(taken.at(-1)?.delivery.headers["x-github-event"]).toBe("ping");
    const form = await deliver("github", "payload=%7B%7D", {
      "content-type": "application/x-www-form-urlencoded",
      "x-hub-signature-256": "good",
    });
    expect(form.statusCode).toBe(202);
    expect(taken.at(-1)?.delivery.body.toString()).toBe("payload=%7B%7D");
  });

  it("refuses deliveries that are not the host's, and hosts that take none", async () => {
    const refused = await deliver("github", "{}", { "x-hub-signature-256": "bad" });
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: "wrong signature" });
    expect(warnings).toHaveLength(1);
    expect((await deliver("gitlab", "{}")).statusCode).toBe(404);
    expect((await deliver("Git_Hub", "{}")).statusCode).toBe(400);
    expect(
      (await deliver("github", "x".repeat(2 * 1024 * 1024), { "x-hub-signature-256": "good" }))
        .statusCode,
    ).toBe(413);
  });
});
