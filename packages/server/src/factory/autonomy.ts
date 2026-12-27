import type { FactoryConfig, RiskRules } from "@nightmill/core";
import type { Pool } from "pg";

/**
 * Earned autonomy: a project that approves or merges by itself keeps doing so
 * while its changes hold. When too many of its recent merged changes failed
 * afterwards or came back at a gate, nightmill tightens it by itself: it
 * approves one level of risk less by itself and does not merge by itself.
 * Only an administrator restores it, once nightmill says it has done well
 * again; tickets merged before a restore no longer count.
 */

export interface AutonomyRules {
  /** Tighten above this share of change failures; null: never for failures. */
  failureRate: number | null;
  /** Tighten above this share of rework; null: never for rework. */
  reworkRate: number | null;
  /** The last this many merged tickets count. */
  window: number;
}

/** How the project's recent merged tickets went. */
export interface Record {
  merged: number;
  failures: number;
  rework: number;
}

const APPROVE = ["none", "low", "medium"] as const;

/** Whether its rules give it any autonomy that could be taken away. */
export function hasAutonomy(risk: RiskRules | undefined): boolean {
  return risk !== undefined && (risk.autoApprove !== "none" || risk.autoMerge);
}

/** Judging takes at least half the window, so that two tickets do not decide. */
export const enough = (rules: AutonomyRules) => Math.ceil(rules.window / 2);

const percent = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`;

/** Why it has to be tightened, as a sentence; undefined if it does not. */
export function tightenReason(record: Record, rules: AutonomyRules): string | undefined {
  if (record.merged < enough(rules)) return undefined;
  const of = `of the last ${record.merged} merged tickets`;
  const failed = record.failures / record.merged;
  if (rules.failureRate !== null && failed > rules.failureRate) {
    return `${percent(record.failures, record.merged)} ${of} failed after the merge (more than ${Math.round(rules.failureRate * 100)}%)`;
  }
  const reworked = record.rework / record.merged;
  if (rules.reworkRate !== null && reworked > rules.reworkRate) {
    return `${percent(record.rework, record.merged)} ${of} were sent back at a gate (more than ${Math.round(rules.reworkRate * 100)}%)`;
  }
  return undefined;
}

/** Whether a tightened project did well enough since, to suggest restoring it. */
export function earnedBack(since: Record, rules: AutonomyRules): boolean {
  return since.merged >= enough(rules) && tightenReason(since, rules) === undefined;
}

/** The rules while tightened: one level of risk less approved by itself, no merging by itself. */
export function tightenedRisk(risk: RiskRules): RiskRules {
  const level = APPROVE.indexOf(risk.autoApprove);
  return {
    ...risk,
    autoApprove: APPROVE[Math.max(0, level - 1)] ?? "none",
    autoMerge: false,
  };
}

/** The configuration while tightened, with a note that says so, as minimum gates leave one. */
export function tightenConfig(config: FactoryConfig, reason: string): FactoryConfig {
  if (config.risk === undefined) return config;
  const risk = tightenedRisk(config.risk);
  const what =
    risk.autoApprove === config.risk.autoApprove
      ? "does not merge by itself"
      : `approves up to \`${risk.autoApprove}\` risk by itself, not \`${config.risk.autoApprove}\`, and does not merge by itself`;
  return {
    ...config,
    risk,
    limited: [...(config.limited ?? []), `autonomy: tightened, ${what}: ${reason}`],
  };
}

/** The project's merged tickets, the latest `limit`, merged after `after` if given. */
export async function readRecord(
  pool: Pool,
  projectId: string,
  limit: number,
  after: Date | null,
): Promise<Record> {
  const { rows } = await pool.query<{ merged: number; failures: number; rework: number }>(
    `with merged as (
       select distinct on (t.id) t.id, e.created_at
       from tickets t join ticket_events e on e.ticket_id = t.id
       where t.project_id = $1 and t.replay is null
         and e.type = 'change.merged' and not e.payload ? 'ignored'
         and ($3::timestamptz is null or e.created_at > $3)
       order by t.id, e.created_at),
     latest as (select id from merged order by created_at desc limit $2)
     select count(*)::int as merged,
       (count(*) filter (where exists (select 1 from change_failures f
          where f.ticket_id = l.id and f.dismissed_at is null)))::int as failures,
       (count(*) filter (where exists (select 1 from ticket_events h
          where h.ticket_id = l.id and h.actor_type = 'user' and h.type = 'gate.decided'
            and h.payload->'event'->>'decision' = 'rejected'
            and not h.payload ? 'ignored')))::int as rework
     from latest l`,
    [projectId, limit, after],
  );
  return rows[0] ?? { merged: 0, failures: 0, rework: 0 };
}

export interface AutonomyState {
  /** Set while tightened. */
  tightened: { since: Date; reason: string } | null;
  restoredAt: Date | null;
}

export async function readState(pool: Pool, projectId: string): Promise<AutonomyState> {
  const { rows } = await pool.query<{
    tightened_at: Date | null;
    reason: string | null;
    restored_at: Date | null;
  }>("select tightened_at, reason, restored_at from project_autonomy where project_id = $1", [
    projectId,
  ]);
  const row = rows[0];
  return {
    tightened:
      row?.tightened_at != null ? { since: row.tightened_at, reason: row.reason ?? "" } : null,
    restoredAt: row?.restored_at ?? null,
  };
}

/** All tightened projects: id → since when and why. */
export async function readTightened(
  pool: Pool,
): Promise<Map<string, { since: Date; reason: string }>> {
  const { rows } = await pool.query<{ project_id: string; tightened_at: Date; reason: string }>(
    "select project_id, tightened_at, reason from project_autonomy where tightened_at is not null",
  );
  return new Map(
    rows.map((row) => [row.project_id, { since: row.tightened_at, reason: row.reason }]),
  );
}

/** Records the tightening; false if it was tightened already. */
export async function tighten(
  pool: Pool,
  project: { id: string; orgId: string },
  reason: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `insert into project_autonomy (project_id, org_id, tightened_at, reason)
     values ($1, $2, now(), $3)
     on conflict (project_id) do update set tightened_at = now(), reason = excluded.reason,
       updated_at = now()
       where project_autonomy.tightened_at is null
     returning project_id`,
    [project.id, project.orgId, reason],
  );
  return rows.length > 0;
}

/** An administrator gives the project its autonomy back; false if it was not tightened. */
export async function restore(pool: Pool, projectId: string, userId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `update project_autonomy set tightened_at = null, reason = null, restored_at = now(),
       restored_by = $2, updated_at = now()
     where project_id = $1 and tightened_at is not null returning project_id`,
    [projectId, userId],
  );
  return rows.length > 0;
}

/** What the project page shows about a project's autonomy. */
export interface AutonomyView {
  /** `none`: its rules give it no autonomy to lose; `earned`: it has it; `tightened`: nightmill took some. */
  level: "none" | "earned" | "tightened";
  /** While tightened: since when, and why. */
  since: string | null;
  reason: string | null;
  /** What counts now: the last merged tickets, since the last restore or tightening. */
  record: Record & { window: number };
  rules: AutonomyRules;
  /** A sentence for administrators, such as that it has earned its autonomy back; null: none. */
  suggestion: string | null;
}

/** The project's autonomy as it stands. */
export async function autonomyView(
  pool: Pool,
  project: {
    id: string;
    config: FactoryConfig;
    autonomyRules?: AutonomyRules;
    tightened?: { ownRisk: RiskRules };
  },
): Promise<AutonomyView> {
  const rules = project.autonomyRules ?? { failureRate: null, reworkRate: null, window: 20 };
  const state = await readState(pool, project.id);
  const own = project.tightened?.ownRisk ?? project.config.risk;
  if (state.tightened !== null) {
    const since = await readRecord(pool, project.id, rules.window, state.tightened.since);
    return {
      level: "tightened",
      since: state.tightened.since.toISOString(),
      reason: state.tightened.reason,
      record: { ...since, window: rules.window },
      rules,
      suggestion: earnedBack(since, rules)
        ? `Since it was tightened, ${since.merged} merged tickets went well: an administrator may restore its autonomy.`
        : null,
    };
  }
  const record = await readRecord(pool, project.id, rules.window, state.restoredAt);
  const level = hasAutonomy(own) ? "earned" : "none";
  const room = own !== undefined && (own.autoApprove !== "medium" || !own.autoMerge);
  const flawless =
    record.merged >= rules.window && record.failures === 0 && record.rework * 10 <= record.merged;
  return {
    level,
    since: null,
    reason: null,
    record: { ...record, window: rules.window },
    rules,
    suggestion:
      room && flawless
        ? `Its last ${record.merged} merged tickets went well, without failures and with little rework: its factory.yaml could let it approve more risk or merge by itself (risk.autoApprove, risk.autoMerge).`
        : null,
  };
}
