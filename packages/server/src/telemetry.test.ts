import { describe, expect, it } from "vitest";
import { parseTraceparent, SPAN_KIND, Tracer, tracerFromEnv } from "./telemetry.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const logger = () => {
  const said: unknown[][] = [];
  const log = (...args: unknown[]) => said.push(args);
  return { said, logger: { debug: log, info: log, warn: log, error: log } };
};

describe("traces", () => {
  it("continue a W3C traceparent, and ignore broken ones", () => {
    expect(parseTraceparent(`00-${TRACE}-00f067aa0ba902b7-01`)).toEqual({
      traceId: TRACE,
      parentSpanId: "00f067aa0ba902b7",
    });
    for (const header of [
      undefined,
      "",
      `01-${TRACE}-00f067aa0ba902b7-01`,
      `00-${"0".repeat(32)}-00f067aa0ba902b7-01`,
      `00-${TRACE}-xyz-01`,
    ]) {
      expect(parseTraceparent(header)).toBeUndefined();
    }
  });

  it("go out in batches as OTLP JSON, and are dropped, said once, when the collector is away", async () => {
    const bodies: unknown[] = [];
    let up = true;
    const { said, logger: log } = logger();
    const tracer = new Tracer({
      endpoint: "http://collector:4318/v1/traces",
      headers: { authorization: "Bearer t" },
      serviceName: "nightmill",
      version: "1.2.3",
      logger: log,
      fetch: (async (_url: string, init: RequestInit) => {
        if (!up) throw new Error("connection refused");
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer t");
        bodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    });
    tracer.record({
      traceId: TRACE,
      name: "run implement",
      kind: SPAN_KIND.internal,
      start: new Date("2026-12-19T00:00:00Z"),
      end: new Date("2026-12-19T00:01:00Z"),
      attributes: {
        "nightmill.stage": "implement",
        "gen_ai.usage.input_tokens": 1000,
        "nightmill.cost_usd": 1.5,
        skipped: undefined,
      },
      error: "the agent failed\nwith details",
    });
    tracer.record({
      traceId: "not-a-trace",
      name: "x",
      kind: 1,
      start: 0n,
      end: 1n,
      attributes: {},
    });
    await tracer.flush();
    expect(bodies).toHaveLength(1);
    const span = (
      bodies[0] as {
        resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[]; resource: unknown }[];
      }
    ).resourceSpans[0];
    expect(span?.resource).toEqual({
      attributes: [
        { key: "service.name", value: { stringValue: "nightmill" } },
        { key: "service.version", value: { stringValue: "1.2.3" } },
      ],
    });
    expect(span?.scopeSpans[0]?.spans).toEqual([
      {
        traceId: TRACE,
        spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
        name: "run implement",
        kind: 1,
        startTimeUnixNano: "1797638400000000000",
        endTimeUnixNano: "1797638460000000000",
        attributes: [
          { key: "nightmill.stage", value: { stringValue: "implement" } },
          { key: "gen_ai.usage.input_tokens", value: { intValue: "1000" } },
          { key: "nightmill.cost_usd", value: { doubleValue: 1.5 } },
        ],
        status: { code: 2, message: "the agent failed" },
      },
    ]);
    up = false;
    for (const _ of [1, 2]) {
      tracer.record({ traceId: TRACE, name: "x", kind: 2, start: 0n, end: 1n, attributes: {} });
      await tracer.flush();
    }
    expect(
      said.filter(([message]) => message === "cannot send traces; dropping them"),
    ).toHaveLength(1);
  });

  it("are sent where OpenTelemetry's variables say, or not at all", () => {
    const { logger: log } = logger();
    const options = { logger: log, version: "dev" };
    expect(tracerFromEnv({}, options)).toBeUndefined();
    expect(
      tracerFromEnv(
        { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_TRACES_EXPORTER: "none" },
        options,
      ),
    ).toBeUndefined();
    expect(tracerFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "c:4318" }, options)).toBeUndefined();
    expect(
      tracerFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318/" }, options),
    ).toBeInstanceOf(Tracer);
    expect(
      tracerFromEnv(
        {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://c/traces",
          OTEL_EXPORTER_OTLP_HEADERS: "a=b%20c,broken",
        },
        options,
      ),
    ).toBeInstanceOf(Tracer);
  });
});
