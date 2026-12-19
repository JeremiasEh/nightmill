import { randomBytes } from "node:crypto";
import type { Logger } from "@nightmill/sdk";

/** OTLP's span kinds. */
export const SPAN_KIND = { internal: 1, server: 2 } as const;

export interface SpanRecord {
  /** 32 hex digits. */
  traceId: string;
  /** 16 hex digits; made if left out. */
  spanId?: string;
  parentSpanId?: string;
  name: string;
  kind: (typeof SPAN_KIND)[keyof typeof SPAN_KIND];
  start: Date | bigint;
  end: Date | bigint;
  attributes: Record<string, string | number | boolean | undefined>;
  error?: string;
}

export interface TracerOptions {
  /** Where OTLP over HTTP takes traces, such as `http://collector:4318/v1/traces`. */
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
  version: string;
  logger: Logger;
  /** For tests. */
  fetch?: typeof fetch;
  flushMs?: number;
}

const MAX_QUEUE = 2048;
const BATCH = 512;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

const nanos = (time: Date | bigint) =>
  (typeof time === "bigint" ? time : BigInt(time.getTime()) * 1_000_000n).toString();

/** Nanoseconds since the epoch, for spans that are timed in the process. */
export const now = (): bigint => BigInt(Date.now()) * 1_000_000n;

export const newSpanId = () => randomBytes(8).toString("hex");
export const newTraceId = () => randomBytes(16).toString("hex");

/** The trace a W3C `traceparent` header continues, if it is a valid one. */
export function parseTraceparent(
  header: string | undefined,
): { traceId: string; parentSpanId: string } | undefined {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(header?.trim() ?? "");
  if (match === null) return undefined;
  const [, traceId, parentSpanId] = match as unknown as [string, string, string];
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return undefined;
  return { traceId, parentSpanId };
}

const attribute = (key: string, value: string | number | boolean) => ({
  key,
  value:
    typeof value === "string"
      ? { stringValue: value }
      : typeof value === "boolean"
        ? { boolValue: value }
        : Number.isInteger(value)
          ? { intValue: String(value) }
          : { doubleValue: value },
});

/**
 * Sends spans to an OpenTelemetry collector with OTLP over HTTP, in JSON, in
 * batches. Spans that cannot be sent are dropped: tracing never holds up
 * the work.
 */
export class Tracer {
  readonly #options: TracerOptions;
  readonly #fetch: typeof fetch;
  #queue: SpanRecord[] = [];
  #timer: NodeJS.Timeout | undefined;
  #failing = false;
  #sending: Promise<void> = Promise.resolve();

  constructor(options: TracerOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  record(span: SpanRecord): void {
    if (!TRACE_ID.test(span.traceId)) return;
    if (this.#queue.length >= MAX_QUEUE) return;
    this.#queue.push(span);
    if (this.#queue.length >= BATCH) void this.flush();
    else this.#timer ??= setTimeout(() => void this.flush(), this.#options.flushMs ?? 5000).unref();
  }

  /** Sends what is queued; resolves when it is sent or given up. */
  flush(): Promise<void> {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    const spans = this.#queue.splice(0, this.#queue.length);
    if (spans.length === 0) return this.#sending;
    this.#sending = this.#sending.then(() => this.#send(spans));
    return this.#sending;
  }

  async #send(spans: SpanRecord[]): Promise<void> {
    const { endpoint, headers, serviceName, version, logger } = this.#options;
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              attribute("service.name", serviceName),
              attribute("service.version", version),
            ],
          },
          scopeSpans: [
            {
              scope: { name: "nightmill", version },
              spans: spans.map((span) => ({
                traceId: span.traceId,
                spanId: span.spanId && SPAN_ID.test(span.spanId) ? span.spanId : newSpanId(),
                ...(span.parentSpanId && SPAN_ID.test(span.parentSpanId)
                  ? { parentSpanId: span.parentSpanId }
                  : {}),
                name: span.name,
                kind: span.kind,
                startTimeUnixNano: nanos(span.start),
                endTimeUnixNano: nanos(span.end),
                attributes: Object.entries(span.attributes).flatMap(([key, value]) =>
                  value === undefined ? [] : [attribute(key, value)],
                ),
                status:
                  span.error === undefined
                    ? { code: 1 }
                    : { code: 2, message: span.error.split("\n")[0]?.slice(0, 500) ?? "" },
              })),
            },
          ],
        },
      ],
    };
    try {
      const response = await this.#fetch(endpoint, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`the collector answered ${response.status}`);
      if (this.#failing) logger.info("sending traces again");
      this.#failing = false;
    } catch (error) {
      // Said once, not for every batch.
      if (!this.#failing) {
        logger.warn("cannot send traces; dropping them", {
          endpoint,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      this.#failing = true;
    }
  }
}

/**
 * A tracer from OpenTelemetry's usual environment variables, or none:
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`; `OTEL_TRACES_EXPORTER=none`
 * turns it off.
 */
export function tracerFromEnv(
  env: NodeJS.ProcessEnv,
  { logger, version }: { logger: Logger; version: string },
): Tracer | undefined {
  if (env.OTEL_TRACES_EXPORTER?.trim() === "none" || env.OTEL_SDK_DISABLED === "true")
    return undefined;
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const endpoint =
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
    (base ? `${base.replace(/\/+$/, "")}/v1/traces` : undefined);
  if (!endpoint) return undefined;
  if (!/^https?:\/\//.test(endpoint)) {
    logger.warn("not sending traces: the OTLP endpoint must be an http or https address", {
      endpoint,
    });
    return undefined;
  }
  const protocol = (
    env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? env.OTEL_EXPORTER_OTLP_PROTOCOL
  )?.trim();
  if (protocol && protocol !== "http/json") {
    logger.warn("nightmill sends traces as OTLP over HTTP in JSON only", { protocol });
  }
  const headers: Record<string, string> = {};
  for (const pair of (
    env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ??
    env.OTEL_EXPORTER_OTLP_HEADERS ??
    ""
  ).split(",")) {
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    try {
      headers[decodeURIComponent(pair.slice(0, at).trim())] = decodeURIComponent(
        pair.slice(at + 1).trim(),
      );
    } catch {
      logger.warn("ignoring an OTLP header that is not URL-encoded");
    }
  }
  return new Tracer({
    endpoint,
    headers,
    serviceName: env.OTEL_SERVICE_NAME?.trim() || "nightmill",
    version,
    logger,
  });
}
