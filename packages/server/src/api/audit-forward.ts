import { createHmac } from "node:crypto";
import type { Logger, Secret } from "@nightmill/sdk";
import type { Pool } from "pg";
import { type ChainedAuditEvent, exportAudit } from "./audit.js";

/** Where the audit log goes, besides nightmill itself. */
export interface AuditTarget {
  name: string;
  /**
   * `https`: JSON to an address, as `ndjson` (one entry a line), `json` (an
   * array) or `splunk` (Splunk's HTTP Event Collector). `otlp`: OpenTelemetry
   * log records, OTLP over HTTP in JSON, such as to a collector.
   */
  kind: "https" | "otlp";
  format: "ndjson" | "json" | "splunk";
}

/** How far a target got, for the Audit log page and the metrics. */
export interface AuditForwardStatus {
  name: string;
  kind: AuditTarget["kind"];
  /** The last entry it took, by its place in the chain; 0: none yet. */
  seq: number;
  /** Entries it has yet to get. */
  behind: number;
  sentAt: string | null;
  /** Why the last try failed, without the address; null once one works again. */
  error: string | null;
}

/** Entries sent at once; a target that falls behind catches up a few batches a round. */
const BATCH = 500;
const BATCHES_A_ROUND = 10;

/**
 * Sends each new audit entry to every target, in the order of the chain, at
 * least once: a target keeps its place in `audit_forwarding`, which moves on
 * only once the target took the batch. An entry may come twice after a
 * failure at the wrong moment; its `seq` and `hash` tell it apart.
 */
export class AuditForwarder {
  readonly #pool: Pool;
  readonly #targets: readonly AuditTarget[];
  readonly #secret: (name: string) => Promise<Secret>;
  readonly #logger: Logger;
  readonly #fetch: typeof fetch;
  readonly #service: { name: string; version: string };

  constructor(options: {
    pool: Pool;
    targets: readonly AuditTarget[];
    /** `name` gives the address; `<name>_header` a header, `<name>_signing_key` the signing key. */
    secret: (name: string) => Promise<Secret>;
    logger: Logger;
    fetch?: typeof fetch;
    service?: { name: string; version: string };
  }) {
    this.#pool = options.pool;
    this.#targets = options.targets;
    this.#secret = options.secret;
    this.#logger = options.logger;
    this.#fetch = options.fetch ?? fetch;
    this.#service = options.service ?? { name: "nightmill", version: "dev" };
  }

  get any(): boolean {
    return this.#targets.length > 0;
  }

  /** One round for every target. Never throws: failures are kept and logged. */
  async forward(): Promise<void> {
    for (const target of this.#targets) await this.#forward(target);
  }

  async #forward(target: AuditTarget): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // One replica at a time per target; the others leave it for the next round.
      const { rows: locked } = await client.query<{ ok: boolean }>(
        "select pg_try_advisory_xact_lock(hashtext('nightmill audit forward ' || $1)) as ok",
        [target.name],
      );
      if (locked[0]?.ok !== true) {
        await client.query("rollback");
        return;
      }
      await client.query(
        "insert into audit_forwarding (name) values ($1) on conflict (name) do nothing",
        [target.name],
      );
      const { rows } = await client.query<{ seq: string }>(
        "select seq from audit_forwarding where name = $1",
        [target.name],
      );
      let after = Number(rows[0]?.seq ?? 0);
      for (let batch = 0; batch < BATCHES_A_ROUND; batch++) {
        const { entries, next } = await exportAudit(this.#pool, { after, limit: BATCH });
        if (entries.length === 0) break;
        try {
          await this.#send(target, entries);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await client.query(
            "update audit_forwarding set error = $2, failed_at = now() where name = $1",
            [target.name, reason.slice(0, 500)],
          );
          this.#logger.warn("cannot forward the audit log", { target: target.name, reason });
          break;
        }
        after = next;
        await client.query(
          "update audit_forwarding set seq = $2, sent_at = now(), error = null where name = $1",
          [target.name, after],
        );
        if (entries.length < BATCH) break;
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      this.#logger.warn("cannot forward the audit log", {
        target: target.name,
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      client.release();
    }
  }

  async #send(target: AuditTarget, entries: ChainedAuditEvent[]): Promise<void> {
    const address = new URL((await this.#secret(target.name)).reveal());
    // A collector next to nightmill may be reached over plain HTTP; anything else is HTTPS.
    const allowed = target.kind === "otlp" ? ["https:", "http:"] : ["https:"];
    if (!allowed.includes(address.protocol)) {
      throw new Error(`the address must start with ${allowed.map((p) => `${p}//`).join(" or ")}`);
    }
    const header = await this.#secret(`${target.name}_header`).then(
      (secret) => parseHeader(secret.reveal()),
      () => undefined,
    );
    const signing = await this.#secret(`${target.name}_signing_key`).catch(() => undefined);
    const { body, type } =
      target.kind === "otlp"
        ? { body: JSON.stringify(otlpLogs(entries, this.#service)), type: "application/json" }
        : formatted(target.format, entries);
    const response = await this.#fetch(address, {
      method: "POST",
      headers: {
        "content-type": type,
        "user-agent": "nightmill",
        ...(header && { [header.name]: header.value }),
        ...(signing && {
          "x-nightmill-signature": `sha256=${createHmac("sha256", signing.reveal()).update(body).digest("hex")}`,
        }),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    // The address can hold a token: never in the message.
    if (!response.ok) throw new Error(`${address.host} answered ${response.status}`);
  }

  /** How far each target got. */
  async status(): Promise<AuditForwardStatus[]> {
    const { rows } = await this.#pool.query<{
      name: string;
      seq: string;
      sent_at: Date | null;
      error: string | null;
      head: string | null;
    }>(
      `select f.name, f.seq, f.sent_at, f.error, (select max(seq) from audit_events) as head
       from audit_forwarding f where f.name = any($1)`,
      [this.#targets.map(({ name }) => name)],
    );
    const head = Number(rows[0]?.head ?? 0);
    return this.#targets.map((target) => {
      const row = rows.find(({ name }) => name === target.name);
      const seq = Number(row?.seq ?? 0);
      return {
        name: target.name,
        kind: target.kind,
        seq,
        behind: Math.max(0, (row ? head : 0) - seq),
        sentAt: row?.sent_at?.toISOString() ?? null,
        error: row?.error ?? null,
      };
    });
  }
}

/** `Name: value`, such as `Authorization: Splunk 1234`. */
export function parseHeader(text: string): { name: string; value: string } {
  const match = /^([A-Za-z0-9-]+):\s*(.+)$/.exec(text.trim());
  if (!match?.[1] || !match[2]) throw new Error("the header secret must be `Name: value`");
  return { name: match[1].toLowerCase(), value: match[2] };
}

function formatted(
  format: AuditTarget["format"],
  entries: ChainedAuditEvent[],
): { body: string; type: string } {
  const records = entries.map((entry) => ({ source: "nightmill", ...entry }));
  if (format === "json") return { body: JSON.stringify(records), type: "application/json" };
  if (format === "splunk") {
    return {
      body: records
        .map((event) =>
          JSON.stringify({
            time: Date.parse(event.at) / 1000,
            source: "nightmill",
            sourcetype: "nightmill:audit",
            event,
          }),
        )
        .join("\n"),
      type: "application/json",
    };
  }
  return {
    body: `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    type: "application/x-ndjson",
  };
}

/** The entries as OpenTelemetry log records. */
export function otlpLogs(
  entries: ChainedAuditEvent[],
  service: { name: string; version: string },
): unknown {
  const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            text("service.name", service.name),
            text("service.version", service.version),
          ],
        },
        scopeLogs: [
          {
            scope: { name: "nightmill.audit" },
            logRecords: entries.map((entry) => {
              const nanos = `${BigInt(Date.parse(entry.at)) * 1_000_000n}`;
              return {
                timeUnixNano: nanos,
                observedTimeUnixNano: nanos,
                severityNumber: 9,
                severityText: "INFO",
                body: { stringValue: `${entry.action}${entry.subject ? ` ${entry.subject}` : ""}` },
                attributes: [
                  text("nightmill.audit.actor", entry.actor),
                  text("nightmill.audit.action", entry.action),
                  ...(entry.subject === null
                    ? []
                    : [text("nightmill.audit.subject", entry.subject)]),
                  { key: "nightmill.audit.seq", value: { intValue: String(entry.seq) } },
                  text("nightmill.audit.hash", entry.hash),
                  text("nightmill.audit.details", JSON.stringify(entry.details)),
                ],
              };
            }),
          },
        ],
      },
    ],
  };
}
