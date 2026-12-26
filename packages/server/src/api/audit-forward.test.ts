import { createHmac } from "node:crypto";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { Secret } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "./audit.js";
import { AuditForwarder, type AuditTarget, otlpLogs, parseHeader } from "./audit-forward.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

describe.skipIf(!databaseUrl)("forwarding the audit log", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    for (const n of [1, 2, 3]) {
      await audit(
        db.pool,
        { name: "ada@example.com" },
        {
          action: "user.add",
          subject: `u${n}@example.com`,
          details: { role: "viewer" },
        },
      );
    }
  });
  afterAll(async () => {
    await db?.drop();
  });

  function forwarder(
    targets: AuditTarget[],
    secrets: Record<string, string>,
    answer: () => number = () => 200,
  ) {
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const warnings: unknown[] = [];
    const f = new AuditForwarder({
      pool: db.pool,
      targets,
      secret: async (name) => {
        const value = secrets[name];
        if (value === undefined) throw new Error(`no secret ${name}`);
        return new Secret(value);
      },
      logger: { ...quiet, warn: (_message: string, fields?: unknown) => warnings.push(fields) },
      fetch: (async (input: string | URL, init?: RequestInit) => {
        sent.push({
          url: String(input),
          headers: init?.headers as Record<string, string>,
          body: String(init?.body),
        });
        return new Response(null, { status: answer() });
      }) as typeof fetch,
      service: { name: "nightmill", version: "1.2.3" },
    });
    return { f, sent, warnings };
  }

  it("sends each entry once, in order, and keeps its place when a target fails", async () => {
    let status = 503;
    const { f, sent, warnings } = forwarder(
      [{ name: "siem", kind: "https", format: "ndjson" }],
      {
        siem: "https://siem.example.com/in?token=s3cret",
        siem_header: "Authorization: Splunk abc",
        siem_signing_key: "k",
      },
      () => status,
    );
    await f.forward();
    expect(sent).toHaveLength(1);
    // The address is never in what is logged or kept.
    expect(warnings).toEqual([{ target: "siem", reason: "siem.example.com answered 503" }]);
    expect((await f.status())[0]).toMatchObject({
      name: "siem",
      seq: 0,
      behind: 3,
      error: "siem.example.com answered 503",
    });

    status = 200;
    await f.forward();
    const [, delivered] = sent;
    const lines = delivered?.body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines?.map(({ seq, subject }) => [seq, subject])).toEqual([
      [1, "u1@example.com"],
      [2, "u2@example.com"],
      [3, "u3@example.com"],
    ]);
    expect(lines?.[0]).toMatchObject({
      source: "nightmill",
      actor: "ada@example.com",
      action: "user.add",
      details: { role: "viewer" },
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(delivered?.headers).toMatchObject({
      "content-type": "application/x-ndjson",
      authorization: "Splunk abc",
      "x-nightmill-signature": `sha256=${createHmac("sha256", "k")
        .update(delivered?.body ?? "")
        .digest("hex")}`,
    });
    expect((await f.status())[0]).toMatchObject({ seq: 3, behind: 0, error: null });

    // Only what is new goes next time.
    await f.forward();
    expect(sent).toHaveLength(2);
    await audit(db.pool, { name: "ada@example.com" }, { action: "user.remove", subject: "u1" });
    await f.forward();
    expect(sent).toHaveLength(3);
    expect(JSON.parse(sent[2]?.body ?? "")).toMatchObject({ seq: 4, action: "user.remove" });
  });

  it("speaks Splunk's HTTP Event Collector, JSON arrays and OpenTelemetry logs", async () => {
    const { f, sent } = forwarder(
      [
        { name: "splunk", kind: "https", format: "splunk" },
        { name: "array", kind: "https", format: "json" },
        { name: "otel", kind: "otlp", format: "ndjson" },
      ],
      {
        splunk: "https://splunk.example.com:8088/services/collector/event",
        array: "https://logs.example.com/in",
        otel: "http://collector:4318/v1/logs",
      },
    );
    await f.forward();
    expect(sent.map(({ url }) => url)).toEqual([
      "https://splunk.example.com:8088/services/collector/event",
      "https://logs.example.com/in",
      "http://collector:4318/v1/logs",
    ]);
    const hec = JSON.parse(sent[0]?.body.split("\n")[0] ?? "");
    expect(hec).toMatchObject({
      source: "nightmill",
      sourcetype: "nightmill:audit",
      time: expect.any(Number),
      event: { seq: 1, action: "user.add" },
    });
    expect(JSON.parse(sent[1]?.body ?? "")).toHaveLength(4);
    const otlp = JSON.parse(sent[2]?.body ?? "");
    const record = otlp.resourceLogs[0].scopeLogs[0].logRecords[0];
    expect(otlp.resourceLogs[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "nightmill" },
    });
    expect(record).toMatchObject({
      severityText: "INFO",
      body: { stringValue: "user.add u1@example.com" },
    });
    expect(record.attributes).toContainEqual({
      key: "nightmill.audit.seq",
      value: { intValue: "1" },
    });
  });

  it("sends over HTTPS only, but lets a collector be reached over HTTP", async () => {
    const { f, sent, warnings } = forwarder([{ name: "plain", kind: "https", format: "json" }], {
      plain: "http://siem.example.com/in",
    });
    await f.forward();
    expect(sent).toEqual([]);
    expect(warnings).toEqual([{ target: "plain", reason: "the address must start with https://" }]);
    expect(() => parseHeader("no colon")).toThrow("`Name: value`");
    expect(parseHeader("DD-API-KEY: 123")).toEqual({ name: "dd-api-key", value: "123" });
    expect(otlpLogs([], { name: "n", version: "v" })).toMatchObject({ resourceLogs: [{}] });
  });
});
