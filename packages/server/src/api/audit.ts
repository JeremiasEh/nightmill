import type { Pool, PoolClient } from "pg";
import type { AuditEventView } from "./types.js";

/** Who did something: a person in the web interface, or what acted for one. */
export interface Actor {
  id?: string | undefined;
  /** An e-mail address, or `the command line`, `the setup code`, `the identity provider`. */
  name: string;
}

/** Whoever runs `nightmill` in the server's container: an administrator of the host. */
export const COMMAND_LINE: Actor = { name: "the command line" };
export const IDENTITY_PROVIDER: Actor = { name: "the identity provider" };
/** nightmill itself, for what it decides by its rules, such as tightening a project's autonomy. */
export const NIGHTMILL: Actor = { name: "nightmill" };

export interface AuditEvent {
  /** Dotted, e.g. `user.added`. */
  action: string;
  subject?: string | undefined;
  /** Never a secret or a password. */
  details?: Record<string, unknown>;
}

/** Records an event; in the caller's transaction, so that it happens with the change or not at all. */
export async function audit(
  db: Pool | PoolClient,
  actor: Actor,
  { action, subject, details = {} }: AuditEvent,
): Promise<void> {
  await db.query(
    `insert into audit_events (actor_id, actor_name, action, subject, details)
     values ($1, $2, $3, $4, $5)`,
    [actor.id ?? null, actor.name, action, subject ?? null, details],
  );
}

/** Newest first, `limit` at a time; `before` continues after the last one seen. */
export async function readAudit(
  pool: Pool,
  { before, limit = 50 }: { before?: number | undefined; limit?: number } = {},
): Promise<{ events: AuditEventView[]; more: boolean }> {
  const { rows } = await pool.query<{
    id: string;
    actor_name: string;
    action: string;
    subject: string | null;
    details: Record<string, unknown>;
    created_at: Date;
  }>(
    `select id, actor_name, action, subject, details, created_at from audit_events
     where $1::bigint is null or id < $1 order by id desc limit $2`,
    [before ?? null, limit + 1],
  );
  return {
    events: rows.slice(0, limit).map((row) => ({
      id: Number(row.id),
      actor: row.actor_name,
      action: row.action,
      subject: row.subject,
      details: row.details,
      at: row.created_at.toISOString(),
    })),
    more: rows.length > limit,
  };
}

/** An entry of the audit log as it is kept: with its place in the hash chain. */
export interface ChainedAuditEvent {
  seq: number;
  /** SHA-256, in hex, over the hash before it and this entry. */
  hash: string;
  at: string;
  actor: string;
  action: string;
  subject: string | null;
  details: Record<string, unknown>;
}

/** What `verifyAudit` found. */
export interface AuditCheck {
  ok: boolean;
  /** How many entries it checked. */
  entries: number;
  /** The last entry: write its `seq` and `hash` down elsewhere to tell later that nothing before it changed. */
  head: { seq: number; hash: string; at: string } | null;
  /** The first entry where the chain breaks, and how. */
  broken?: { seq: number; reason: string };
}

const BATCH = 5000;

/**
 * Follows the hash chain from the first entry to the last. A changed entry
 * no longer has its hash, and a removed one leaves a gap. Someone who can
 * write to the database could also make all hashes after a change anew: a
 * head kept outside, such as in a SIEM, shows that.
 */
export async function verifyAudit(pool: Pool | PoolClient): Promise<AuditCheck> {
  let entries = 0;
  let previous: { seq: number; hash: string; at: string } | null = null;
  for (;;) {
    const result: { rows: { seq: string; hash: string; created_at: Date; expected: string }[] } =
      await pool.query(
        `select seq, hash, created_at,
         nightmill_audit_digest(coalesce(lag(hash) over (order by seq), $2), seq, actor_name,
           action, subject, details, created_at) as expected
       from audit_events where seq > $1 order by seq limit $3`,
        [previous?.seq ?? 0, previous?.hash ?? "", BATCH],
      );
    const { rows } = result;
    for (const row of rows) {
      const seq: number = Number(row.seq);
      const expectedSeq: number = (previous?.seq ?? 0) + 1;
      if (seq !== expectedSeq) {
        const reason =
          expectedSeq === seq - 1
            ? `entry ${expectedSeq} is missing`
            : `entries ${expectedSeq} to ${seq - 1} are missing`;
        return { ok: false, entries, head: previous, broken: { seq: expectedSeq, reason } };
      }
      if (row.hash !== row.expected) {
        return {
          ok: false,
          entries,
          head: previous,
          broken: { seq, reason: `entry ${seq} is not as it was written` },
        };
      }
      entries++;
      previous = { seq, hash: row.hash, at: row.created_at.toISOString() };
    }
    if (rows.length < BATCH) return { ok: true, entries, head: previous };
  }
}

/** Entries after `after`, oldest first, with their hashes: for a SIEM to fetch what is new. */
export async function exportAudit(
  pool: Pool,
  { after = 0, limit = 500 }: { after?: number; limit?: number } = {},
): Promise<{ entries: ChainedAuditEvent[]; next: number }> {
  const { rows } = await pool.query<{
    seq: string;
    hash: string;
    actor_name: string;
    action: string;
    subject: string | null;
    details: Record<string, unknown>;
    created_at: Date;
  }>(
    `select seq, hash, actor_name, action, subject, details, created_at from audit_events
     where seq > $1 order by seq limit $2`,
    [after, limit],
  );
  const entries = rows.map((row) => ({
    seq: Number(row.seq),
    hash: row.hash,
    at: row.created_at.toISOString(),
    actor: row.actor_name,
    action: row.action,
    subject: row.subject,
    details: row.details,
  }));
  return { entries, next: entries.at(-1)?.seq ?? after };
}
