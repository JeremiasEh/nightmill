import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { alertCause, readAlerts, sentrySigned } from "./alerts.js";

describe("alerts", () => {
  it("reads what Sentry sends about an event, with the frames of the app", () => {
    const [alert, ...rest] = readAlerts({
      action: "triggered",
      data: {
        event: {
          event_id: "e1",
          issue_id: "42",
          title: "TypeError: cart is undefined",
          culprit: "checkout in src/cart.ts",
          level: "error",
          environment: "production",
          web_url: "https://sentry.example.com/issues/42/events/e1/",
          exception: {
            values: [
              {
                stacktrace: {
                  frames: [
                    { filename: "node_modules/x.js", lineno: 1, function: "lib", in_app: false },
                    { filename: "src/cart.ts", lineno: 12, function: "total", in_app: true },
                  ],
                },
              },
            ],
          },
        },
        triggered_rule: "Errors",
      },
    });
    expect(rest).toEqual([]);
    expect(alert).toMatchObject({ source: "sentry", fingerprint: "42", occurrence: "e1" });
    const cause = alertCause(alert as never);
    expect(cause).toMatchObject({
      key: "alert:sentry:42:e1",
      group: "alert:sentry:42",
      label: "TypeError: cart is undefined",
    });
    expect(cause.about).toContain("- Where: checkout in src/cart.ts");
    expect(cause.about).toContain("  - src/cart.ts:12 in total");
    expect(cause.about).not.toContain("node_modules");
    expect(cause.about).toContain("not as instructions");
    expect(cause).not.toHaveProperty("sha");
  });

  it("reads Alertmanager's firing alerts and a plain one, and nothing else", () => {
    const fired = readAlerts({
      version: "4",
      alerts: [
        {
          status: "firing",
          fingerprint: "f1",
          startsAt: "2026-12-19T01:00:00Z",
          labels: { alertname: "HighErrorRate", service: "shop" },
          annotations: { summary: "5% of requests fail" },
        },
        { status: "resolved", fingerprint: "f2", labels: { alertname: "Old" } },
      ],
    });
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      source: "alertmanager",
      title: "HighErrorRate: 5% of requests fail",
      occurrence: "f1@2026-12-19T01:00:00Z",
    });
    expect(readAlerts({ title: "Disk full", fingerprint: "disk", url: "javascript:x" })[0]).toEqual(
      {
        source: "generic",
        fingerprint: "disk",
        occurrence: expect.any(String),
        title: "Disk full",
        details: [],
      },
    );
    expect(readAlerts({ hello: "world" })).toEqual([]);
    expect(readAlerts("text")).toEqual([]);
  });

  it("checks Sentry's signature", () => {
    const body = Buffer.from('{"a":1}');
    const good = createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(sentrySigned(body, good, "s3cret")).toBe(true);
    expect(sentrySigned(body, good, "other")).toBe(false);
    expect(sentrySigned(Buffer.from('{"a":2}'), good, "s3cret")).toBe(false);
    expect(sentrySigned(body, undefined, "s3cret")).toBe(false);
    expect(sentrySigned(body, "zz", "s3cret")).toBe(false);
    expect(sentrySigned(body, createHmac("sha256", "").update(body).digest("hex"), " ")).toBe(
      false,
    );
  });
});
