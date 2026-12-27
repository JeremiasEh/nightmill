import type { FactoryConfig, RiskRules } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  autonomyView,
  earnedBack,
  hasAutonomy,
  readRecord,
  readState,
  restore,
  tighten,
  tightenConfig,
  tightenedRisk,
  tightenReason,
} from "./autonomy.js";

const rules = { failureRate: 0.2, reworkRate: 0.5, window: 20 };
const risk = (fields: Partial<RiskRules> = {}): RiskRules =>
  ({ autoApprove: "medium", autoMerge: true, ...fields }) as RiskRules;

describe("earned autonomy", () => {
  it("tightens only on enough tickets, above a rate", () => {
    expect(tightenReason({ merged: 9, failures: 9, rework: 0 }, rules)).toBeUndefined();
    expect(tightenReason({ merged: 20, failures: 4, rework: 10 }, rules)).toBeUndefined();
    expect(tightenReason({ merged: 20, failures: 5, rework: 0 }, rules)).toBe(
      "25% of the last 20 merged tickets failed after the merge (more than 20%)",
    );
    expect(tightenReason({ merged: 10, failures: 0, rework: 6 }, rules)).toBe(
      "60% of the last 10 merged tickets were sent back at a gate (more than 50%)",
    );
    // Turned off.
    expect(
      tightenReason(
        { merged: 20, failures: 20, rework: 20 },
        { ...rules, failureRate: null, reworkRate: null },
      ),
    ).toBeUndefined();
  });

  it("says when it has earned its autonomy back", () => {
    expect(earnedBack({ merged: 9, failures: 0, rework: 0 }, rules)).toBe(false);
    expect(earnedBack({ merged: 10, failures: 0, rework: 1 }, rules)).toBe(true);
    expect(earnedBack({ merged: 10, failures: 3, rework: 0 }, rules)).toBe(false);
  });

  it("takes one level of risk and merging away, and notes it", () => {
    expect(hasAutonomy(undefined)).toBe(false);
    expect(hasAutonomy(risk({ autoApprove: "none", autoMerge: false }))).toBe(false);
    expect(hasAutonomy(risk({ autoApprove: "none" }))).toBe(true);
    expect(tightenedRisk(risk())).toMatchObject({ autoApprove: "low", autoMerge: false });
    expect(tightenedRisk(risk({ autoApprove: "low" }))).toMatchObject({ autoApprove: "none" });
    expect(tightenedRisk(risk({ autoApprove: "none" }))).toMatchObject({ autoApprove: "none" });
    const config = { stages: [], tasks: [], risk: risk() } as unknown as FactoryConfig;
    const tightened = tightenConfig(config, "25% failed");
    expect(tightened.risk).toMatchObject({ autoApprove: "low", autoMerge: false });
    expect(tightened.limited).toEqual([
      "autonomy: tightened, approves up to `low` risk by itself, not `medium`, and does not merge by itself: 25% failed",
    ]);
    expect(tightenConfig({ ...config, risk: risk({ autoApprove: "none" }) }, "x").limited).toEqual([
      "autonomy: tightened, does not merge by itself: x",
    ]);
  });
});

describe.skipIf(!databaseUrl)("earned autonomy, recorded", () => {
  let db: TestDatabase;
  let org: string;
  let user: string;
  let projectId: string;
  let counter = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    org = (
      await db.pool.query<{ id: string }>(
        "insert into organizations (slug, name) values ('a', 'A') returning id",
      )
    ).rows[0]?.id as string;
    projectId = (
      await db.pool.query<{ id: string }>(
        "insert into projects (org_id, slug, name) values ($1, 'shop', 'Shop') returning id",
        [org],
      )
    ).rows[0]?.id as string;
    user = (
      await db.pool.query<{ id: string }>(
        "insert into users (email, display_name) values ('boss@example.com', 'Boss') returning id",
      )
    ).rows[0]?.id as string;
  });
  afterAll(async () => {
    await db?.drop();
  });

  /** A merged ticket: failed afterwards, sent back on the way, or neither. */
  async function merged({
    failed = false,
    reworked = false,
    minutesAgo = 120,
  } = {}): Promise<string> {
    const externalId = `SHOP-${++counter}`;
    const id = (
      await db.pool.query<{ id: string }>(
        `insert into tickets (org_id, project_id, tracker, external_id, title, status)
         values ($1, $2, 'git', $3, $3, 'done') returning id`,
        [org, projectId, externalId],
      )
    ).rows[0]?.id as string;
    const event = (type: string, actor: string, payload: object) =>
      db.pool.query(
        `insert into ticket_events (org_id, ticket_id, type, actor_type, payload, created_at)
         values ($1, $2, $3, $4, $5, now() - $6 * interval '1 minute' + $7 * interval '1 millisecond')`,
        [org, id, type, actor, { event: { type, ...payload } }, minutesAgo, counter],
      );
    if (reworked) await event("gate.decided", "user", { decision: "rejected" });
    await event("change.merged", "system", {});
    if (failed) {
      await db.pool.query(
        `insert into change_failures (ticket_id, org_id, source, reason) values ($1, $2, 'person', 'x')`,
        [id, org],
      );
    }
    return id;
  }

  it("counts the latest merged tickets, tightens once, and starts over after a restore", async () => {
    for (let i = 0; i < 6; i++) await merged();
    for (let i = 0; i < 4; i++) await merged({ failed: true });
    await merged({ reworked: true });
    expect(await readRecord(db.pool, projectId, 20, null)).toEqual({
      merged: 11,
      failures: 4,
      rework: 1,
    });
    // Only the latest of them.
    expect(await readRecord(db.pool, projectId, 5, null)).toEqual({
      merged: 5,
      failures: 4,
      rework: 1,
    });
    const project = { id: projectId, orgId: org };
    expect(await tighten(db.pool, project, "36% failed")).toBe(true);
    expect(await tighten(db.pool, project, "again")).toBe(false);
    await db.pool.query(
      "update project_autonomy set tightened_at = now() - interval '1 hour' where project_id = $1",
      [projectId],
    );
    const state = await readState(db.pool, projectId);
    expect(state.tightened?.reason).toBe("36% failed");

    const config = { stages: [], tasks: [], risk: risk() } as unknown as FactoryConfig;
    const view = await autonomyView(db.pool, {
      id: projectId,
      config: tightenConfig(config, "36% failed"),
      autonomyRules: rules,
      tightened: { ownRisk: risk() },
    });
    expect(view).toMatchObject({
      level: "tightened",
      reason: "36% failed",
      record: { merged: 0, window: 20 },
      suggestion: null,
    });
    // Ten good tickets since: it may be restored.
    for (let i = 0; i < 10; i++) await merged({ minutesAgo: 30 });
    const better = await autonomyView(db.pool, {
      id: projectId,
      config,
      autonomyRules: rules,
      tightened: { ownRisk: risk() },
    });
    expect(better.record.merged).toBe(10);
    expect(better.suggestion).toMatch(/an administrator may restore/);

    expect(await restore(db.pool, projectId, user)).toBe(true);
    expect(await restore(db.pool, projectId, user)).toBe(false);
    const after = await readState(db.pool, projectId);
    expect(after.tightened).toBeNull();
    // What came before the restore no longer counts.
    expect(await readRecord(db.pool, projectId, 20, after.restoredAt)).toEqual({
      merged: 0,
      failures: 0,
      rework: 0,
    });
    expect(
      await autonomyView(db.pool, { id: projectId, config, autonomyRules: rules }),
    ).toMatchObject({ level: "earned", reason: null, suggestion: null });
  });
});
