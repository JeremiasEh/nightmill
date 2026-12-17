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
