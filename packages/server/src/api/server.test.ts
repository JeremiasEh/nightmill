import { createECDH, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodePlugin } from "@nightmill/agent-claude-code";
import { parseFactoryYaml, type TicketEvent } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { ModelAccessError, Secret } from "@nightmill/sdk";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../engine/engine.js";
import { NoChangesError } from "../factory/changes.js";
import { EvalRefusedError } from "../factory/evals.js";
import { EvidenceSigner, verifyEvidence } from "../factory/evidence.js";
import { RunLogs } from "../factory/run-logs.js";
import { Stops } from "../factory/stops.js";
import { ProjectSetupError } from "../instance/project-setup.js";
import { S3Error } from "../instance/s3.js";
import { SecretStore } from "../instance/secrets.js";
import { SettingsError, SettingsStore } from "../instance/settings.js";
import type { SpanRecord, Tracer } from "../telemetry.js";
import { Accounts } from "./accounts.js";
import { LoginError } from "./oidc.js";
import { WebPush } from "./push.js";
import { ScimDirectory } from "./scim-directory.js";
import { type ApiOptions, createApi } from "./server.js";
import type { RunLogView, TicketDetailView, TicketView } from "./types.js";

const parsed = parseFactoryYaml(`
version: 1
models: { default: anthropic/claude-opus-5-5 }
tasks:
  update:
    description: Update dependencies
    on: { schedule: "0 6 * * 1", timeZone: Europe/Berlin }
    agent: developer
    prompt: repo://update.md
    approvers: ["user:boss@example.com"]
stages:
  implement: { agent: developer }
  design: { agent: developer, approvers: [role:architect] }
  release:
    environments:
      staging: { url: "https://<ticket>.staging.example.com/" }
      production: { gate: manual, approvers: ["user:boss@example.com"] }
`);
if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
const { config } = parsed;

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const HOST = "localhost:7080";

/** Configuration as code: the settings of `file` count, as these tests expect. */
const asCode = (file: Record<string, unknown>) => ({
  ...file,
  settings: { fromFile: true, ...(file.settings as object | undefined) },
});

describe.skipIf(!databaseUrl)("API", () => {
  let db: TestDatabase;
  let engine: Engine;
  let logs: RunLogs;
  let directory: string;
  let options: ApiOptions;
  let app: FastifyInstance;
  let accounts: Accounts;
  let password: string;
  let cookie: string;
  let counter = 0;
  const ids = { org: "", project: "", otherOrg: "", otherProject: "" };
  const secrets: string[] = [];

  const call = (
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    { body, ...rest }: { body?: unknown; headers?: Record<string, string> } = {},
    api = app,
  ) =>
    api.inject({
      method,
      url: `/api/v1${url}`,
      headers: { host: HOST, cookie, ...rest.headers },
      ...(body === undefined ? {} : { payload: body as object }),
    } satisfies InjectOptions);

  const login = async (email: string, secret: string) => {
    const response = await call("POST", "/session", {
      body: { email, password: secret },
      headers: { cookie: "" },
    });
    return { response, cookie: String(response.headers["set-cookie"] ?? "").split(";")[0] ?? "" };
  };

  async function ticket(project = ids.project, org = ids.org) {
    const externalId = `t-${++counter}`;
    const { ticketId } = await engine.store.importTicket({
      orgId: org,
      projectId: project,
      tracker: "git",
      ticket: { externalId, title: `Title ${externalId}`, body: "", labels: [] },
    });
    return ticketId;
  }
  async function toGate(id: string, stage = "implement", attempt = 1) {
    const run = { stage, attempt };
    const change = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };
    await engine.store.submit(id, { type: "run.succeeded", ...run }, { type: "agent" });
    await engine.store.submit(id, { type: "change.published", ...run, change }, { type: "system" });
  }
  const approve = (stage: string, attempt = 1) => ({
    body: { stage, attempt, decision: "approved" },
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const insert = async (text: string, values: unknown[]) =>
      (await db.pool.query(`${text} returning id`, values)).rows[0].id as string;
    const org = "insert into organizations (slug, name) values ($1, $1)";
    const project = "insert into projects (org_id, slug, name) values ($1, $2, $2)";
    ids.org = await insert(org, ["default"]);
    ids.otherOrg = await insert(org, ["other"]);
    ids.project = await insert(project, [ids.org, "shop"]);
    ids.otherProject = await insert(project, [ids.otherOrg, "secret"]);

    // Not started: the tests play the workers.
    engine = new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers: {} as never,
      logger: silent,
    });
    await engine.migrate();
    directory = await mkdtemp(join(tmpdir(), "nightmill-api-"));
    logs = new RunLogs({ directory, logger: silent });
    accounts = new Accounts(db.pool);
    const agent = await claudeCodePlugin.create(
      { image: `sha256:${"a".repeat(64)}` },
      { logger: silent, secret: () => Promise.reject(new Error("unused")) },
    );
    options = {
      pool: db.pool,
      store: engine.store,
      accounts,
      logs,
      agent: async (name) => (name === "developer" ? agent : undefined),
      approvers: { "role:architect": ["octocat", "Ada@example.com"] },
      isConfigured: (slug) => slug === "shop",
      // Everyone is a member of these: who sees which project is tested on its own.
      projectRoles: () => ({ shop: { viewer: ["everyone"] }, work: { viewer: ["everyone"] } }),
      startEval: async (_project, { stage }) => {
        if (stage !== "implement")
          throw new EvalRefusedError(`there is no agent stage \`${stage}\``);
        return { eval: "e1" };
      },
      readChanges: async (projectId, ticketId, since) => {
        if (since !== undefined) throw new NoChangesError("there is no such earlier state");
        return { sha: `${projectId} ${ticketId}` } as never;
      },
      readEvidence: async (projectId, ticketId) =>
        ({ ticket: { id: ticketId, project: projectId }, signature: null }) as never,
      readRecording: async (_projectId, _runId, { path, stored }) =>
        path.endsWith("gone.png") ? undefined : Buffer.from(`bytes of ${stored ?? path}`),
      tasks: async () =>
        [ids.project, ids.otherProject].flatMap((projectId) =>
          config.tasks.map((task) => ({ projectId, task })),
        ),
      budgetOf: (slug) => (slug === "shop" ? { monthUsd: 20 } : undefined),
      publicUrl: "http://localhost:7080",
      logger: {
        ...silent,
        warn: (message, fields) => secrets.push(message + JSON.stringify(fields)),
      },
    };
    app = await createApi(options);
    password = await accounts.add("Jo@example.com", "Jo");
  }, 60_000);

  beforeEach(async () => {
    cookie = (await login("jo@example.com", password)).cookie;
  });

  afterAll(async () => {
    await app?.close();
    await db?.drop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  describe("login", () => {
    it("needs a session for everything but health and login", async () => {
      const id = await ticket();
      for (const [method, url] of [
        ["GET", "/session"],
        ["GET", "/projects"],
        ["GET", "/costs"],
        ["GET", "/tasks"],
        ["POST", "/projects/shop/tasks/update/start"],
        ["POST", "/password"],
        ["GET", "/tickets"],
        ["GET", `/tickets/${id}`],
        ["GET", `/runs/${id}/log`],
        ["GET", `/tickets/${id}/changes`],
        ["POST", `/tickets/${id}/decision`],
        ["POST", `/tickets/${id}/retry`],
        ["POST", `/tickets/${id}/cancel`],
        ["DELETE", "/session"],
        ["GET", "/unknown"],
      ] as const) {
        for (const value of ["", "nightmill=", "nightmill=wrong"]) {
          const response = await call(method, url, { headers: { cookie: value } });
          expect(response.statusCode, `${method} ${url} ${value}`).toBe(401);
        }
      }
      expect((await call("GET", "/health", { headers: { cookie: "" } })).json()).toEqual({
        status: "ok",
      });
      expect((await call("GET", "/unknown")).statusCode).toBe(404);
    });

    it("signs in, says who it is, and signs out", async () => {
      const { response, cookie: mine } = await login("JO@example.com", password);
      expect(response.json()).toMatchObject({ user: { email: "Jo@example.com", name: "Jo" } });
      const set = String(response.headers["set-cookie"]);
      expect(set).toMatch(/HttpOnly/);
      expect(set).toMatch(/SameSite=Strict/);
      const headers = { cookie: mine };
      expect((await call("GET", "/session", { headers })).json().user.name).toBe("Jo");
      const stored = await db.pool.query("select token_sha256 from sessions");
      expect(JSON.stringify(stored.rows)).not.toContain(mine.split("=")[1]);

      expect((await call("DELETE", "/session", { headers })).statusCode).toBe(204);
      expect((await call("GET", "/session", { headers })).statusCode).toBe(401);
      // Only this one.
      expect((await call("GET", "/session")).statusCode).toBe(200);
    });

    it("gives the same answer for a wrong password and an unknown address", async () => {
      const wrong = await login("jo@example.com", "pass-wrong");
      const unknown = await login("nobody@example.com", password);
      expect(wrong.response.statusCode).toBe(401);
      expect(unknown.response.statusCode).toBe(401);
      expect(unknown.response.json()).toEqual(wrong.response.json());
      expect(wrong.cookie).toBe("");
      expect(secrets.join()).not.toMatch(/pass-wrong|example\.com/);
      expect((await call("POST", "/session", { body: { email: "x" } })).statusCode).toBe(400);
    });

    it("checks only a few passwords at once", async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => login("jo@example.com", "wrong")),
      );
      const codes = results.map(({ response }) => response.statusCode);
      expect(new Set(codes)).toEqual(new Set([401, 429]));
      expect((await login("jo@example.com", password)).response.statusCode).toBe(200);
    });

    it("slows down guessing the password of an address, whether it has an account or not", async () => {
      for (const email of ["guessed@example.com", "nobody@example.org"]) {
        if (email === "guessed@example.com") await accounts.add(email);
        const codes: number[] = [];
        for (let i = 0; i < 11; i++) {
          codes.push((await login(i % 2 ? email : email.toUpperCase(), "x")).response.statusCode);
        }
        expect(codes).toEqual([...Array(10).fill(401), 429]);
      }
      await accounts.remove("guessed@example.com");
      // Others are not held up.
      expect((await login("jo@example.com", password)).response.statusCode).toBe(200);
    });

    it("changes the password, and ends the account's other sessions", async () => {
      const first = await accounts.add("change@example.com");
      const other = (await login("change@example.com", first)).cookie;
      const mine = (await login(" change@example.com ", ` ${first}\n`)).cookie;
      const headers = { cookie: mine };
      const change = async (current: string, next: string) =>
        (await call("POST", "/password", { headers, body: { current, password: next } }))
          .statusCode;
      const next = "a long sentence of mine";

      expect(await change("wrong", next)).toBe(403);
      expect(await change(first, "too short")).toBe(400);
      expect((await call("GET", "/session", { headers: { cookie: other } })).statusCode).toBe(200);

      expect(await change(first, next)).toBe(204);
      expect((await call("GET", "/session", { headers })).statusCode).toBe(200);
      expect((await call("GET", "/session", { headers: { cookie: other } })).statusCode).toBe(401);
      expect((await call("GET", "/session")).statusCode).toBe(200); // someone else's
      expect((await login("change@example.com", first)).response.statusCode).toBe(401);
      expect((await login("change@example.com", next)).response.statusCode).toBe(200);
      await accounts.remove("change@example.com");
    });

    it("ends sessions that are old, unused, or lost their account", async () => {
      const valid = async () => (await call("GET", "/session")).statusCode === 200;
      const age = (change: string) => db.pool.query(`update sessions set ${change}`);
      expect(await valid()).toBe(true);
      await age("last_seen_at = now() - interval '8 days'");
      expect(await valid()).toBe(false);
      await age("last_seen_at = now() - interval '6 days'");
      expect(await valid()).toBe(true); // and that counts as seen
      const { rows } = await db.pool.query(
        "select count(*)::int as n from sessions where last_seen_at > now() - interval '1 minute'",
      );
      expect(rows[0].n).toBe(1);
      await age("expires_at = now() - interval '1 second'");
      expect(await valid()).toBe(false);
      await accounts.prune();
      expect((await db.pool.query("select 1 from sessions")).rowCount).toBe(0);

      const first = await accounts.add("temp@example.com");
      cookie = (await login("temp@example.com", first)).cookie;
      expect(await valid()).toBe(true);
      const second = await accounts.resetPassword("temp@example.com");
      expect(await valid()).toBe(false);
      expect((await login("temp@example.com", first)).response.statusCode).toBe(401);
      cookie = (await login("temp@example.com", second)).cookie;
      expect(await valid()).toBe(true);
      await accounts.remove("temp@example.com");
      expect(await valid()).toBe(false);
      expect((await login("temp@example.com", second)).response.statusCode).toBe(401);
      // The same address can come back, with a new password.
      await expect(accounts.add("temp@example.com")).resolves.not.toBe(second);
      await expect(accounts.add("temp@example.com")).rejects.toThrow(/already/);
      await accounts.remove("temp@example.com");
    });
  });

  describe("other websites", () => {
    it("refuses addresses that are not nightmill's (DNS rebinding)", async () => {
      for (const host of ["evil.example", "localhost.evil.example:7080", "192.168.1.5:7080"]) {
        const response = await call("GET", "/health", { headers: { host } });
        expect(response.statusCode, host).toBe(421);
      }
      for (const host of ["localhost:9999", "127.0.0.1:7080", "[::1]:7080"]) {
        expect((await call("GET", "/health", { headers: { host } })).statusCode, host).toBe(200);
      }
    });

    it("refuses changes from pages of other origins, also on the same host", async () => {
      const id = await ticket();
      for (const origin of ["https://evil.example", "http://localhost:3000", "null"]) {
        const response = await call("POST", `/tickets/${id}/cancel`, { headers: { origin } });
        expect(response.statusCode, origin).toBe(403);
      }
      const own = { headers: { origin: `http://${HOST}` } };
      expect((await call("POST", `/tickets/${id}/cancel`, own)).statusCode).toBe(200);
    });

    it("takes JSON only", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/session",
        headers: { host: HOST, "content-type": "text/plain" },
        payload: JSON.stringify({ email: "jo@example.com", password }),
      });
      expect(response.statusCode).toBe(415);
    });

    it("works behind a proxy with HTTPS, with a cookie for HTTPS only", async () => {
      const api = await createApi({ ...options, publicUrl: "https://mill.example.com" });
      try {
        const headers = { host: "mill.example.com", origin: "https://mill.example.com" };
        const body = { email: "jo@example.com", password };
        const response = await call("POST", "/session", { body, headers }, api);
        expect(response.statusCode).toBe(200);
        expect(response.headers["set-cookie"]).toMatch(/^__Host-nightmill=.*Secure/);
        const plain = { ...headers, origin: "http://mill.example.com" };
        expect((await call("POST", "/session", { body, headers: plain }, api)).statusCode).toBe(
          403,
        );
      } finally {
        await api.close();
      }
    });
  });

  describe("reading", () => {
    it("lists projects and tickets, but nothing of other organizations", async () => {
      const id = await ticket();
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, cost_microusd) values ($1, $2, 'implement', 1, 1500000)`,
        [ids.org, id],
      );
      const { projects } = (await call("GET", "/projects")).json();
      expect(projects.map((project: { slug: string }) => project.slug)).toEqual(["shop"]);
      expect(projects[0].costMicroUsd).toBe(1500000);
      expect(projects[0].tickets.running).toBeGreaterThanOrEqual(1);

      const { tickets } = (await call("GET", "/tickets")).json();
      const found = tickets.find((candidate: { id: string }) => candidate.id === id);
      expect(found).toMatchObject({
        project: "shop",
        status: "running",
        stage: "implement",
        phase: "running",
        attempt: 1,
        costMicroUsd: 1500000,
      });
      expect(JSON.stringify(tickets)).not.toContain(foreign);
      expect((await call("GET", "/tickets?project=secret&status=all")).json().tickets).toEqual([]);
      for (const url of [`/tickets/${foreign}`, `/tickets/${ids.org}`]) {
        expect((await call("GET", url)).statusCode).toBe(404);
      }
      expect((await call("POST", `/tickets/${foreign}/cancel`)).statusCode).toBe(404);

      const limited = (await call("GET", "/tickets?limit=1&status=all")).json();
      expect(limited.tickets).toHaveLength(1);
      expect(limited.more).toBe(true);
      // Two changed in the same millisecond, at a page's end: each comes once, by its id.
      const all = (await call("GET", "/tickets?status=all")).json();
      expect(all).toMatchObject({ more: false, next: null });
      const [a, b] = all.tickets.slice(0, 2).map((ticket: { id: string }) => ticket.id);
      await db.pool.query(
        "update tickets set updated_at = '2026-12-01T10:00:00.123456Z' where id = $1",
        [a],
      );
      await db.pool.query(
        "update tickets set updated_at = '2026-12-01T10:00:00.123999Z' where id = $1",
        [b],
      );
      const whole = (await call("GET", "/tickets?status=all")).json().tickets;
      const paged: string[] = [];
      let after: string | null = "";
      while (after !== null) {
        const page: { tickets: { id: string }[]; more: boolean; next: string | null } = (
          await call("GET", `/tickets?status=all&limit=1${after ? `&after=${after}` : ""}`)
        ).json();
        paged.push(...page.tickets.map((ticket) => ticket.id));
        expect(page.next === null).toBe(!page.more);
        after = page.next;
      }
      expect(paged).toEqual(whole.map((ticket: { id: string }) => ticket.id));
      expect(new Set(paged).size).toBe(whole.length);
      expect((await call("GET", "/tickets?after=bm9wZQ")).json().error).toMatch(/no `next`/);
      for (const query of ["status=nope", "limit=0", "unknown=1", "after=bm9wZQ"]) {
        expect((await call("GET", `/tickets?${query}`)).statusCode, query).toBe(400);
      }
      expect((await call("GET", "/tickets/not-a-uuid")).statusCode).toBe(400);
    });

    it("shows each project's autonomy, and lets its administrators restore it", async () => {
      let tightened = true;
      const view = () => ({
        level: tightened ? "tightened" : "earned",
        since: tightened ? "2026-12-20T10:00:00.000Z" : null,
        reason: tightened ? "25% failed" : null,
        record: { merged: 4, failures: 1, rework: 0, window: 20 },
        rules: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        suggestion: null,
      });
      const restored: string[] = [];
      const api = await createApi({
        ...options,
        autonomyOf: async (slug) => (slug === "shop" ? (view() as never) : undefined),
        restoreAutonomy: async (slug) => {
          restored.push(slug);
          const was = tightened;
          tightened = false;
          return was;
        },
      });
      const shop = (await call("GET", "/projects", {}, api))
        .json()
        .projects.find(({ slug }: { slug: string }) => slug === "shop");
      expect(shop.autonomy).toMatchObject({ level: "tightened", reason: "25% failed" });
      const reviewer = await login(
        "auto@example.com",
        await accounts.add("auto@example.com", "A", "reviewer"),
      );
      const restore = (headers?: Record<string, string>) =>
        call("POST", "/projects/shop/autonomy/restore", headers ? { headers } : {}, api);
      expect((await restore({ cookie: reviewer.cookie })).statusCode).toBe(403);
      const done = await restore();
      expect(done.statusCode).toBe(200);
      expect(done.json().autonomy.level).toBe("earned");
      expect((await restore()).statusCode).toBe(409);
      expect((await call("POST", "/projects/nope/autonomy/restore", {}, api)).statusCode).toBe(404);
      expect(restored).toEqual(["shop", "shop"]);
      const audited = await db.pool.query<{ subject: string }>(
        "select subject from audit_events where action = 'project.autonomy_restored'",
      );
      expect(audited.rows).toEqual([{ subject: "shop" }]);
      await accounts.remove("auto@example.com");
    });

    it("takes reports of failed changes from reviewers, and dismissals from administrators", async () => {
      const id = await ticket();
      await toGate(id);
      const report = (body: object, headers?: Record<string, string>) =>
        call("POST", `/tickets/${id}/failure`, { body, ...(headers && { headers }) });
      // Not merged yet.
      expect((await report({ reason: "Checkout broke" })).statusCode).toBe(409);
      await engine.store.submit(id, { type: "change.merged" }, { type: "system" });
      expect((await report({ reason: " " })).statusCode).toBe(400);
      const viewer = await login(
        "look@example.com",
        await accounts.add("look@example.com", "L", "viewer"),
      );
      expect((await report({ reason: "x" }, { cookie: viewer.cookie })).statusCode).toBe(403);
      const reviewer = await login(
        "rev@example.com",
        await accounts.add("rev@example.com", "Rev", "reviewer"),
      );
      const reported = await report({ reason: "Checkout broke" }, { cookie: reviewer.cookie });
      expect(reported.statusCode).toBe(200);
      expect(reported.json().failure).toMatchObject({
        source: "person",
        reason: "Checkout broke",
        reportedBy: "Rev",
        dismissed: null,
      });
      expect((await report({ reason: "again" })).statusCode).toBe(409);
      expect((await call("GET", `/tickets/${id}`)).json().failure.reason).toBe("Checkout broke");
      // Only administrators say it was none.
      const dismiss = (headers?: Record<string, string>) =>
        call("DELETE", `/tickets/${id}/failure`, headers ? { headers } : {});
      expect((await dismiss({ cookie: reviewer.cookie })).statusCode).toBe(403);
      const dismissed = await dismiss();
      expect(dismissed.statusCode).toBe(200);
      expect(dismissed.json().failure.dismissed).toMatchObject({ by: "Jo" });
      expect((await dismiss()).statusCode).toBe(404);
      const audited = await db.pool.query<{ action: string; actor_name: string }>(
        `select action, actor_name from audit_events
         where action like 'ticket.failure%' order by id`,
      );
      expect(audited.rows).toEqual([
        { action: "ticket.failure_reported", actor_name: "rev@example.com" },
        { action: "ticket.failure_dismissed", actor_name: "Jo@example.com" },
      ]);
      await accounts.remove("look@example.com");
      await accounts.remove("rev@example.com");
    });

    it("shows how the projects deliver, week by week", async () => {
      const { rows } = await db.pool.query<{ id: string }>(
        "insert into projects (org_id, slug, name) values ($1, 'work', 'Work') returning id",
        [ids.org],
      );
      const flow = rows[0]?.id as string;
      // Monday of this week, 01:00 UTC: when the changes below were merged.
      const merged =
        "date_trunc('week', now() at time zone 'UTC') at time zone 'UTC' + interval '1 hour'";
      const event = (id: string, type: string, actor: string, event: object, at = merged) =>
        db.pool.query(
          `insert into ticket_events (org_id, ticket_id, type, actor_type, payload, created_at)
           values ($1, $2, $3, $4, $5, ${at})`,
          [ids.org, id, type, actor, { event: { type, ...event } }],
        );
      const accepted = async (hours: number, usd: number) => {
        const id = await ticket(flow);
        await db.pool.query(
          `update tickets set created_at = ${merged} - $2 * interval '1 hour' where id = $1`,
          [id, hours],
        );
        await db.pool.query(
          `insert into runs (org_id, ticket_id, stage, attempt, model, cost_microusd, started_at, finished_at)
           values ($1, $2, 'implement', 1, 'm', $3, now(), now())`,
          [ids.org, id, usd * 1e6],
        );
        return id;
      };
      // Nobody had to do anything.
      const alone = await accepted(10, 1);
      await event(alone, "change.merged", "system", {});
      // Sent back once, then approved.
      const reworked = await accepted(30, 2);
      await event(reworked, "gate.decided", "user", { decision: "rejected" });
      await event(reworked, "gate.decided", "user", { decision: "approved" });
      await event(reworked, "change.merged", "user", {});
      // The agent asked.
      const asked = await accepted(20, 0);
      await event(asked, "questions.answered", "user", {});
      await event(asked, "change.merged", "system", {});
      // Reverted after the merge: a change failure. A dismissed one does not count.
      for (const [id, dismissed] of [
        [alone, false],
        [asked, true],
      ] as const) {
        await db.pool.query(
          `insert into change_failures (ticket_id, org_id, source, reason, dismissed_at)
           values ($1, $2, 'revert', 'Reverted', ${dismissed ? "now()" : "null"})`,
          [id, ids.org],
        );
      }
      // An error from production.
      const alert = await ticket(flow);
      await db.pool.query(
        `update tickets set cause = '{"key": "alert:sentry:abc:1"}', created_at = ${merged} where id = $1`,
        [alert],
      );
      // Another organization's work does not count.
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      await db.pool.query(
        `insert into ticket_events (org_id, ticket_id, type, actor_type, payload)
         values ($1, $2, 'change.merged', 'system', '{}')`,
        [ids.otherOrg, foreign],
      );

      const answer = await call("GET", "/delivery?weeks=4");
      expect(answer.statusCode).toBe(200);
      const { scopes } = answer.json();
      expect(
        scopes.map(({ kind, name }: { kind: string; name: string }) => `${kind} ${name}`),
      ).toEqual(expect.arrayContaining(["all all projects", "project work", "project shop"]));
      expect(scopes.some(({ name }: { name: string }) => name === "secret")).toBe(false);
      const weeks = scopes.find(({ name }: { name: string }) => name === "work").weeks;
      expect(weeks).toHaveLength(4);
      expect(weeks.slice(0, 3).every(({ merged }: { merged: number }) => merged === 0)).toBe(true);
      expect(weeks[0].leadTimeHours).toEqual({ median: null, p85: null });
      expect(weeks[3]).toEqual({
        week: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        merged: 3,
        leadTimeHours: { median: 20, p85: 27 },
        autonomous: 1,
        interventions: 2,
        rework: 1,
        failures: 1,
        costMicroUsd: 3e6,
        alerts: 1,
      });
      expect(new Date(`${weeks[3].week}T00:00:00Z`).getUTCDay()).toBe(1);
      expect((await call("GET", "/delivery?weeks=53")).statusCode).toBe(400);
    });

    it("adds up costs by project, stage and model, and shows what is left of a budget", async () => {
      await db.pool.query("delete from runs");
      const mine = await ticket();
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      let attempt = 0;
      const spend = (org: string, id: string, stage: string, usd: number, ended: string | null) =>
        db.pool.query(
          `insert into runs (org_id, ticket_id, stage, attempt, model, cost_microusd, input_tokens, started_at, finished_at)
           values ($1, $2, $3, $4, 'm', $5, 10, '2020-01-01', ${ended})`,
          [org, id, stage, ++attempt, usd * 1e6],
        );
      const month = "date_trunc('month', now(), 'UTC')";
      await spend(ids.org, mine, "implement", 2, "now()");
      await spend(ids.org, mine, "implement", 3, month);
      await spend(ids.org, mine, "design", 4, month);
      await spend(ids.org, mine, "design", 5, `${month} - interval '1 second'`);
      await spend(ids.org, mine, "design", 0, null); // still going on
      await spend(ids.otherOrg, foreign, "implement", 100, "now()");

      const costs = async (query = "") => (await call("GET", `/costs${query}`)).json().costs;
      expect(await costs()).toEqual([
        {
          project: "shop",
          stage: "implement",
          model: "m",
          runs: 2,
          inputTokens: 20,
          outputTokens: 0,
          costMicroUsd: 5e6,
        },
        expect.objectContaining({ stage: "design", runs: 1, costMicroUsd: 4e6 }),
      ]);
      expect(await costs("?period=all")).toMatchObject([
        { stage: "design", runs: 2, costMicroUsd: 9e6 },
        { stage: "implement", runs: 2, costMicroUsd: 5e6 },
      ]);
      expect((await call("GET", "/costs?period=week")).statusCode).toBe(400);
      expect((await call("GET", "/projects")).json().projects[0].budgets).toEqual([
        { period: "month", limitMicroUsd: 20e6, spentMicroUsd: 9e6 },
      ]);
    });

    it("exports what runs cost as CSV, by day, project, stage and model", async () => {
      const mine = await ticket();
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      let attempt = 0;
      const spend = (org: string, id: string, stage: string, usd: number, ended: string) =>
        db.pool.query(
          `insert into runs (org_id, ticket_id, stage, attempt, model, cost_microusd, input_tokens, output_tokens, started_at, finished_at)
           values ($1, $2, $3, $4, 'anthropic/claude-opus-5-5', $5, 10, 2, '2020-01-01', $6)`,
          [org, id, stage, ++attempt, usd * 1e6, ended],
        );
      await spend(ids.org, mine, "implement", 1.5, "2021-05-31T23:59:59Z");
      await spend(ids.org, mine, "implement", 2, "2021-06-01T00:00:00Z");
      await spend(ids.org, mine, "implement", 0.25, "2021-06-01T12:00:00Z");
      await spend(ids.org, mine, "=HYPERLINK(1)", 1, "2021-06-02T08:00:00Z");
      await spend(ids.otherOrg, foreign, "implement", 100, "2021-06-01T10:00:00Z");

      const answer = await call("GET", "/costs/export?from=2021-06-01&to=2021-06-30");
      expect(answer.statusCode).toBe(200);
      expect(answer.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(answer.headers["content-disposition"]).toBe(
        'attachment; filename="nightmill-costs-2021-06-01-2021-06-30.csv"',
      );
      // Another organization's runs, and those of the day before, are not in it; a spreadsheet takes no formula.
      expect(answer.body.split("\r\n")).toEqual([
        "day,project,stage,model,runs,input_tokens,output_tokens,cost_usd",
        "2021-06-01,shop,implement,anthropic/claude-opus-5-5,2,20,4,2.250000",
        "2021-06-02,shop,'=HYPERLINK(1),anthropic/claude-opus-5-5,1,10,2,1.000000",
        "",
      ]);
      for (const query of [
        "from=2026-12-02&to=2026-12-01",
        "from=2025-01-01&to=2026-12-31",
        "from=x",
      ]) {
        expect((await call("GET", `/costs/export?${query}`)).statusCode, query).toBe(400);
      }
      // By default the current month.
      expect((await call("GET", "/costs/export")).statusCode).toBe(200);
      await db.pool.query("delete from runs where ticket_id = any($1)", [[mine, foreign]]);
    });

    it("lists tasks and starts them by hand, but not twice", async () => {
      const list = async () => (await call("GET", "/tasks")).json().tasks;
      expect(await list()).toEqual([
        {
          project: "shop",
          name: "update",
          description: "Update dependencies",
          trigger: "0 6 * * 1 (Europe/Berlin)",
          next: expect.stringMatching(/T0[45]:00:00.000Z$/),
          startable: true,
          problem: null,
          busy: false,
          last: null,
        },
      ]);
      const start = (path: string) => call("POST", `/projects/${path}/start`);
      for (const path of ["shop/tasks/nope", "secret/tasks/update", "nope/tasks/update"]) {
        expect((await start(path)).statusCode, path).toBe(404);
      }
      const { statusCode, ...response } = await start("shop/tasks/update");
      expect(statusCode).toBe(200);
      const started = response.json();
      expect(started).toMatchObject({
        externalId: "update-1",
        title: expect.stringMatching(/^Update dependencies \(\d{4}-\d\d-\d\d\)$/),
        stage: "update",
        phase: "running",
        history: [{ actor: { name: "Jo" } }],
      });
      expect((await list())[0].last).toMatchObject({ id: started.id, status: "running" });
      const again = await start("shop/tasks/update");
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toContain("update-1");

      // The task's own gate applies, not one of the pipeline's.
      await toGate(started.id, "update");
      const decided = await call("POST", `/tickets/${started.id}/decision`, approve("update"));
      expect(decided.json()).toEqual({ error: "only the approvers of `update` may decide this" });
      await call("POST", `/tickets/${started.id}/cancel`);
      expect((await start("shop/tasks/update")).json().externalId).toBe("update-2");
    });

    it("shows what there is to decide, and since when", async () => {
      const id = await ticket();
      const read = async () => {
        const { tickets } = (await call("GET", "/tickets")).json() as { tickets: TicketView[] };
        return tickets.find((candidate) => candidate.id === id) as TicketView;
      };
      expect(await read()).toMatchObject({ change: null, summary: null });
      const run = { stage: "implement", attempt: 1 };
      const change = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };
      const submit = (event: TicketEvent) => engine.store.submit(id, event, { type: "system" });
      await submit({ type: "run.succeeded", ...run, summary: "Added it." });
      expect((await read()).summary).toBeNull(); // not published yet
      await submit({ type: "change.published", ...run, change });
      const waiting = await read();
      expect(waiting).toMatchObject({ change, summary: "Added it.", phase: "gate" });

      // An event that changes nothing does not make it wait anew, nor replace the summary.
      await submit({ type: "run.succeeded", ...run, summary: "Late." });
      expect(await read()).toMatchObject({ since: waiting.since, summary: "Added it." });

      const again = { type: "gate.decided", stage: "implement", decision: "rejected" } as const;
      await submit({ ...again, feedback: [{ author: "Jo", body: "No." }] });
      const reworked = await read();
      expect(reworked).toMatchObject({ change, summary: null, status: "running" });
      expect(Date.parse(reworked.since)).toBeGreaterThan(Date.parse(waiting.since));
    });

    it("follows a run's log, and keeps other organizations' logs closed", async () => {
      const insert = async (org: string, ticketId: string) =>
        (
          await db.pool.query(
            `insert into runs (org_id, ticket_id, stage, attempt, agent_runtime)
             values ($1, $2, 'implement', 1, 'developer') returning id`,
            [org, ticketId],
          )
        ).rows[0].id as string;
      const run = await insert(ids.org, await ticket());
      const read = async (after: number, id = run) =>
        (await call("GET", `/runs/${id}/log?after=${after}`)).json() as RunLogView;
      expect(await read(0)).toMatchObject({ entries: [], ended: false, deleted: false });

      const log = await logs.open(run);
      await db.pool.query("update runs set log_uri = $2 where id = $1", [run, log.location]);
      const say = (content: object) =>
        log.write("stdout", JSON.stringify({ type: "assistant", message: { content: [content] } }));
      await log.write("nightmill", "[image] STEP 1");
      await say({ type: "text", text: "Hello" });
      const first = await read(0);
      expect(first.entries).toMatchObject([
        { kind: "output", stream: "nightmill", text: "[image] STEP 1" },
        { kind: "message", text: "Hello" },
      ]);
      expect((await read(first.next)).entries).toEqual([]);
      await say({ type: "tool_use", name: "Bash", input: { command: "x".repeat(9000) } });
      await log.close();
      await db.pool.query("update runs set finished_at = now() where id = $1", [run]);
      const second = await read(first.next);
      expect(second).toMatchObject({ start: first.next, more: false, ended: true });
      expect(second.entries).toMatchObject([{ kind: "tool", name: "Bash" }]);
      expect(JSON.stringify(second).length).toBeLessThan(5000);
      // A position that is none: from the beginning.
      expect((await read(first.next + 3)).start).toBe(0);

      // A check's run has no agent: its findings and result read as what it says.
      const checkRun = (
        await db.pool.query(
          `insert into runs (org_id, ticket_id, stage, attempt) values ($1, $2, 'scan', 1) returning id`,
          [ids.org, await ticket()],
        )
      ).rows[0].id as string;
      const checkLog = await logs.open(checkRun);
      await db.pool.query("update runs set log_uri = $2 where id = $1", [
        checkRun,
        checkLog.location,
      ]);
      await checkLog.write("stdout", "scanning");
      await checkLog.write(
        "stdout",
        '{"type":"finding","severity":"high","title":"A key","path":"a.ts","line":3,"rule":"keys"}',
      );
      await checkLog.write("stdout", '{"type":"result","outcome":"succeeded","summary":"Done."}');
      await checkLog.close();
      expect((await read(0, checkRun)).entries).toMatchObject([
        { kind: "output", stream: "stdout", text: "scanning" },
        { kind: "message", text: "high: A key (a.ts:3) [keys]" },
        { kind: "result", outcome: "succeeded", text: "Done." },
      ]);

      await rm(join(directory, `${run}.ndjson`));
      expect(await read(0)).toMatchObject({ entries: [], deleted: true });

      const foreign = await insert(ids.otherOrg, await ticket(ids.otherProject, ids.otherOrg));
      expect((await call("GET", `/runs/${foreign}/log`)).statusCode).toBe(404);
    });
  });

  describe("deciding", () => {
    it("approves what was seen, and records who did", async () => {
      const id = await ticket();
      const decide = (body: object) => call("POST", `/tickets/${id}/decision`, { body });
      expect((await decide(approve("implement").body)).statusCode).toBe(409); // still running
      await toGate(id);
      expect((await decide({ ...approve("implement").body, attempt: 2 })).statusCode).toBe(409);
      expect((await decide({ ...approve("design").body })).statusCode).toBe(409);
      expect((await decide({ stage: "implement", attempt: 1, decision: "rejected" })).statusCode) //
        .toBe(400); // without a comment

      const response = await decide({
        stage: "implement",
        attempt: 1,
        decision: "rejected",
        comment: "Add a test.",
      });
      const rejected = response.json() as TicketDetailView;
      expect(rejected).toMatchObject({ status: "running", attempt: 2, change: { id: "7" } });
      expect(rejected.history.at(-1)).toMatchObject({
        actor: { type: "user", name: "Jo" },
        event: { decision: "rejected", feedback: [{ author: "Jo", body: "Add a test." }] },
      });
      // Refused decisions left no trace.
      expect(rejected.history.filter(({ event }) => event.type === "gate.decided")).toHaveLength(1);
      await toGate(id, "implement", 2);
      expect((await decide(approve("implement").body)).statusCode).toBe(409); // run 1 was decided
      const approved = (await decide(approve("implement", 2).body)).json() as TicketDetailView;
      expect(approved).toMatchObject({ stage: "design", status: "running" });
      // Who decided goes with the decision, for approval stages that count people.
      expect(
        approved.history.findLast(({ event }) => event.type === "gate.decided")?.event,
      ).toMatchObject({ decision: "approved", by: "Jo" });
    });

    it("answers what the agent asks, in the order it asked", async () => {
      const id = await ticket();
      const answer = (body: object) => call("POST", `/tickets/${id}/answers`, { body });
      const body = { stage: "implement", attempt: 1, answers: ["404", ""] };
      expect((await answer(body)).statusCode).toBe(409); // it asks nothing
      const questions = [
        { question: "405 or 404?", options: ["405", "404"] },
        { question: "Allow header?", options: [] },
      ];
      const event = { type: "run.asked", stage: "implement", attempt: 1, questions } as const;
      await engine.store.submit(id, event, { type: "agent" });
      const shown = (await call("GET", `/tickets/${id}`)).json() as TicketDetailView;
      expect(shown).toMatchObject({ phase: "question", questions });
      expect((await answer({ ...body, answers: ["404"] })).statusCode).toBe(409);
      expect((await answer({ ...body, attempt: 0 })).statusCode).toBe(409);
      const answered = (await answer(body)).json() as TicketDetailView;
      expect(answered).toMatchObject({ phase: "running", attempt: 2, questions: null });
      expect(answered.history.at(-1)?.event).toMatchObject({
        answers: [
          { author: "Jo", body: "You asked: 405 or 404?\n\nAnswer: 404" },
          {
            author: "Jo",
            body: "You asked: Allow header?\n\nAnswer: (no answer: decide yourself)",
          },
        ],
      });
    });

    it("leaves a gate with approvers to them, per environment too", async () => {
      const id = await ticket();
      await toGate(id);
      const decide = (stage: string) => call("POST", `/tickets/${id}/decision`, approve(stage));
      await decide("implement");
      await toGate(id, "design");
      expect((await decide("design")).statusCode).toBe(403);
      const jo = cookie;
      cookie = (await login("ada@example.com", await accounts.add("ada@example.com"))).cookie;
      const next = await decide("design");
      expect(next.json()).toMatchObject({
        stage: "release",
        phase: "manual",
        environment: "staging",
        pipeline: [
          { name: "implement", kind: "agent", environments: [] },
          { name: "design", kind: "agent", environments: [] },
          { name: "release", kind: "deploy", environments: ["staging", "production"] },
        ],
      });
      expect(next.json().previews).toEqual([]);
      // Deployed to staging: reviewers can look at it there.
      await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, status) values ($1, $2, 'release.staging', 1, 'succeeded')`,
        [ids.org, id],
      );
      expect((await call("GET", `/tickets/${id}`)).json().previews).toEqual([
        {
          stage: "release",
          environment: "staging",
          url: `https://${next.json().externalId}.staging.example.com/`,
        },
      ]);
      // Staging has no approvers; production only one.
      const staging = { body: { ...approve("release").body, attempt: next.json().attempt } };
      const atProduction = await call("POST", `/tickets/${id}/decision`, {
        ...staging,
        headers: { cookie: jo },
      });
      expect(atProduction.json()).toMatchObject({ phase: "manual", environment: "production" });
      const release = {
        body: { ...approve("release").body, attempt: atProduction.json().attempt },
      };
      for (const who of [cookie, jo]) {
        const headers = { cookie: who };
        const response = await call("POST", `/tickets/${id}/decision`, { ...release, headers });
        expect(response.statusCode).toBe(403);
      }
      cookie = (await login("boss@example.com", await accounts.add("boss@example.com"))).cookie;
      const ready = await call("POST", `/tickets/${id}/decision`, release);
      // Every stage passed: a person merges the pull request, or may still send it back.
      expect(ready.json()).toMatchObject({ status: "waiting", phase: "merge" });
      expect(ready.json().may).toMatchObject({ decide: true });
      const again = await call("POST", `/tickets/${id}/decision`, {
        body: { ...release.body, attempt: ready.json().attempt },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toMatch(/can only be sent back/);
    });

    it("retries blocked tickets and cancels open ones", async () => {
      const id = await ticket();
      const post = async (action: string) => {
        const response = await call("POST", `/tickets/${id}/${action}`);
        return response.statusCode === 200 ? response.json().status : response.statusCode;
      };
      expect(await post("retry")).toBe(409);
      for (const attempt of [1, 2]) {
        const event = {
          type: "run.failed",
          stage: "implement",
          attempt,
          reason: "broken",
        } as const;
        await engine.store.submit(id, event, { type: "system" });
      }
      const blocked = (await call("GET", `/tickets/${id}`)).json();
      expect(blocked).toMatchObject({ status: "waiting", phase: "blocked" });
      expect(blocked.reason).toContain("broken");
      expect(await post("retry")).toBe("running");
      expect(await post("cancel")).toBe("cancelled");
      expect(await post("cancel")).toBe(409);
    });

    it("lets whoever may decide take a ticket over, and give it back to run through the gate", async () => {
      const id = await ticket();
      const take = () => call("POST", `/tickets/${id}/take`);
      const running = await take();
      expect(running.statusCode).toBe(409);
      expect(running.json().error).toMatch(/^wait until/);
      await toGate(id);
      const taken = await take();
      expect(taken.json()).toMatchObject({
        status: "waiting",
        phase: "taken",
        reason: "Jo works on the branch by hand",
        change: { url: "https://example.com/pull/7" },
      });
      expect(taken.json().history.at(-1)).toMatchObject({
        actor: { type: "user", name: "Jo" },
        event: { type: "ticket.taken", by: "Jo" },
      });
      expect((await take()).json().error).toBe("Jo has taken it over already");
      // Nobody decides meanwhile.
      expect((await call("POST", `/tickets/${id}/decision`, approve("implement"))).statusCode).toBe(
        409,
      );

      const giveBack = (message?: string) =>
        call("POST", `/tickets/${id}/give-back`, {
          body: message === undefined ? {} : { message },
        });
      const back = await giveBack("Fixed the query by hand; please add the tests.");
      expect(back.json()).toMatchObject({ status: "running", phase: "running", attempt: 2 });
      expect(back.json().history.at(-1).event.feedback[0].body).toContain(
        "They say: Fixed the query by hand; please add the tests.",
      );
      expect((await giveBack()).statusCode).toBe(409);
    });

    it("shows changes to whoever may see the ticket", async () => {
      const id = await ticket();
      expect((await call("GET", `/tickets/${id}/changes`)).json()).toEqual({
        sha: `${ids.project} ${id}`,
      });
      const earlier = await call("GET", `/tickets/${id}/changes?since=${"a".repeat(40)}`);
      expect(earlier.statusCode).toBe(404);
      expect((await call("GET", `/tickets/${id}/changes?since=main`)).statusCode).toBe(400);
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      expect((await call("GET", `/tickets/${foreign}/changes`)).statusCode).toBe(404);
    });

    it("lets administrators stop all runs, or those of a group or project, and resume them", async () => {
      const stopped: string[] = [];
      const api = await createApi({
        ...options,
        emergency: {
          stops: new Stops(db.pool),
          known: (scope, name) => (scope === "group" ? name === "regulated" : name === "shop"),
          stopRuns: async (scope, name) => {
            stopped.push(`${scope} ${name}`);
            return 2;
          },
        },
      });
      try {
        const stop = (body: unknown, headers?: Record<string, string>) =>
          call("PUT", "/stops", { body, ...(headers && { headers }) }, api);
        expect((await stop({ scope: "project", name: "shop", reason: "leaks" })).json()).toEqual({
          stopped: 2,
        });
        expect((await stop({ scope: "instance", reason: "maintenance" })).statusCode).toBe(200);
        expect((await stop({ scope: "group", name: "nobody", reason: "x" })).statusCode).toBe(404);
        expect((await stop({ scope: "project", name: "shop", reason: " " })).statusCode).toBe(400);
        expect(stopped).toEqual(["project shop", "instance "]);
        const listed = (await call("GET", "/stops", {}, api)).json().stops;
        expect(
          listed.map(({ scope, name, reason }: Record<string, string>) => [scope, name, reason]),
        ).toEqual([
          ["instance", "", "maintenance"],
          ["project", "shop", "leaks"],
        ]);
        // Everyone sees what is stopped; only administrators change it.
        const as = await login(
          "stop@example.com",
          await accounts.add("stop@example.com", "S", "operations"),
        );
        const headers = { cookie: as.cookie };
        expect((await call("GET", "/stops", { headers }, api)).json().stops).toHaveLength(2);
        expect((await stop({ scope: "instance", reason: "x" }, headers)).statusCode).toBe(403);
        await accounts.remove("stop@example.com");
        expect((await call("DELETE", "/stops?scope=instance", {}, api)).json()).toEqual({
          resumed: true,
        });
        expect((await call("DELETE", "/stops?scope=instance", {}, api)).statusCode).toBe(404);
        expect((await call("DELETE", "/stops?scope=project&name=shop", {}, api)).statusCode).toBe(
          200,
        );
      } finally {
        await db.pool.query("delete from stops");
      }
    });

    it("lists the notification channels, and sends a test message, for administrators", async () => {
      const tested: string[] = [];
      const api = await createApi({
        ...options,
        notifications: {
          channels: () => [{ name: "team", kind: "slack", projects: [], events: ["gate"] }],
          test: async (name) => {
            tested.push(name);
            if (tested.length > 1) throw new Error("hooks.slack.com answered 404");
          },
        },
      });
      expect((await call("GET", "/notifications", {}, api)).json().channels).toEqual([
        { name: "team", kind: "slack", projects: [], events: ["gate"] },
      ]);
      expect((await call("POST", "/notifications/team/test", {}, api)).json()).toEqual({
        sent: true,
      });
      const failed = await call("POST", "/notifications/team/test", {}, api);
      expect(failed.statusCode).toBe(502);
      expect(failed.json().error).toBe(
        "the message did not get there: hooks.slack.com answered 404",
      );
      expect((await call("POST", "/notifications/ghost/test", {}, api)).statusCode).toBe(404);
      const as = await login(
        "note@example.com",
        await accounts.add("note@example.com", "N", "operations"),
      );
      expect(
        (await call("GET", "/notifications", { headers: { cookie: as.cookie } }, api)).statusCode,
      ).toBe(403);
      await accounts.remove("note@example.com");
    });

    it("shows each project of the reader's organizations against the policies' rules", async () => {
      const api = await createApi({
        ...options,
        compliance: async () => [
          {
            orgId: ids.org,
            slug: "shop",
            groups: ["regulated"],
            problem: null,
            notes: ["n"],
            exceptions: [],
          },
          {
            orgId: randomUUID(),
            slug: "other",
            groups: [],
            problem: "x",
            notes: [],
            exceptions: [],
          },
        ],
      });
      expect((await call("GET", "/compliance", {}, api)).json()).toEqual({
        projects: [
          { project: "shop", groups: ["regulated"], problem: null, notes: ["n"], exceptions: [] },
        ],
      });
    });

    it("gives the evidence package to whoever may see the ticket, as a file to keep", async () => {
      const id = await ticket();
      const evidence = await call("GET", `/tickets/${id}/evidence`);
      expect(evidence.json()).toEqual({ ticket: { id, project: ids.project }, signature: null });
      expect(evidence.headers["content-disposition"]).toMatch(
        /^inline; filename="evidence-shop-[^"]+\.json"$/,
      );
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      expect((await call("GET", `/tickets/${foreign}/evidence`)).statusCode).toBe(404);
      // Without a secrets key, nothing signs them.
      expect((await call("GET", "/evidence/key")).statusCode).toBe(404);
    });

    it("serves what a run recorded, only as a video or picture, to whoever may see the ticket", async () => {
      const id = await ticket();
      const { rows } = await db.pool.query<{ id: string }>(
        `insert into runs (org_id, ticket_id, stage, attempt, recordings) values ($1, $2, 'e2e', 1, $3) returning id`,
        [
          ids.org,
          id,
          JSON.stringify([
            { path: "out/a b/video.webm", bytes: 9 },
            { path: "out/gone.png", bytes: 9 },
            { path: "out/page.html", bytes: 9 },
          ]),
        ],
      );
      const run = rows[0]?.id as string;
      const video = await call("GET", `/tickets/${id}/recordings/${run}/out/a%20b/video.webm`);
      expect(video.statusCode).toBe(200);
      expect(video.body).toBe("bytes of out/a b/video.webm");
      expect(video.headers).toMatchObject({
        "content-type": "video/webm",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      });
      const status = async (url: string) => (await call("GET", url)).statusCode;
      expect(await status(`/tickets/${id}/recordings/${run}/out/page.html`)).toBe(404);
      expect(await status(`/tickets/${id}/recordings/${run}/out/other.webm`)).toBe(404);
      expect(await status(`/tickets/${id}/recordings/${run}/out/gone.png`)).toBe(404);
      const foreign = await ticket(ids.otherProject, ids.otherOrg);
      expect(await status(`/tickets/${foreign}/recordings/${run}/out/a%20b/video.webm`)).toBe(404);
    });

    it("takes comments on lines along when changes are requested", async () => {
      const id = await ticket();
      await toGate(id);
      const decide = (body: object) =>
        call("POST", `/tickets/${id}/decision`, {
          body: { stage: "implement", attempt: 1, ...body },
        });
      const comments = [
        { path: "a.ts", line: 3, body: " Why? " },
        { path: "b.ts", body: "Typo." },
      ];
      expect((await decide({ decision: "approved", comments })).statusCode).toBe(400);
      expect((await decide({ decision: "rejected", comments })).statusCode).toBe(200);
      const { history } = (await call("GET", `/tickets/${id}`)).json();
      expect(history.at(-1).event.feedback).toEqual([
        { author: "Jo", body: "Why?", path: "a.ts", line: 3 },
        { author: "Jo", body: "Typo.", path: "b.ts" },
      ]);
    });

    it("repeats runs for admins, and keeps replays out of the board", async () => {
      const original = await ticket();
      const { rows } = await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, model, status, input, base_commit)
         values ($1, $2, 'implement', 1, 'a/one', 'succeeded', '{}', 'abc') returning id`,
        [ids.org, original],
      );
      const replay = {
        eval: "e1",
        run: rows[0].id,
        ticket: original,
        task: null,
        stage: "implement",
        model: "a/two",
        base: "abc",
        start: "abc",
        judge: false,
      };
      const [id] = await engine.store.startReplays(
        { orgId: ids.org, projectId: ids.project, replays: [{ title: "Again", replay }] },
        { type: "system" },
      );
      const post = (body: unknown, slug = "shop") =>
        call("POST", `/projects/${slug}/evals`, { body });
      const started = await post({ stage: "implement", model: "a/two", runs: { last: 1 } });
      expect(started.json()).toMatchObject({
        id: "e1",
        model: "a/two",
        items: [{ id, status: "running", original: { ticket: original, model: "a/one" } }],
      });
      expect((await post({ stage: "nope", runs: { last: 1 } })).statusCode).toBe(409);
      expect((await post({ stage: "implement", runs: { last: 21 } })).statusCode).toBe(400);
      expect((await post({ stage: "implement", runs: { last: 1 } }, "secret")).statusCode).toBe(
        404,
      );

      const all = (await call("GET", "/tickets?status=all&limit=500")).json().tickets;
      expect(all.map((each: TicketView) => each.id)).not.toContain(id);
      expect((await call("GET", `/tickets/${id}`)).json()).toMatchObject({
        replay: { run: rows[0].id, ticket: original, promptRef: null },
      });
      expect((await call("GET", "/quality")).json().evals).toHaveLength(1);
    });

    it("lets each role do only what it may", async () => {
      const id = await ticket();
      await toGate(id);
      const as = await login(
        "role@example.com",
        await accounts.add("role@example.com", "R", "viewer"),
      );
      const headers = { cookie: as.cookie };
      const post = async (url: string, body?: unknown) =>
        (await call("POST", url, { headers, body })).statusCode;
      const decide = () => post(`/tickets/${id}/decision`, approve("implement").body);

      expect(as.response.json()).toMatchObject({
        role: "viewer",
        hasPassword: true,
        version: "dev",
      });
      expect((await call("GET", `/tickets/${id}`, { headers })).statusCode).toBe(200);
      expect(await decide()).toBe(403);
      // Counts at once, without a new login.
      await accounts.setRole("role@example.com", "reviewer");
      for (const action of ["retry", "cancel"]) {
        expect(await post(`/tickets/${id}/${action}`)).toBe(403);
      }
      expect(await post("/projects/shop/tasks/update/start")).toBe(403);
      expect(await decide()).toBe(200);
      await accounts.setRole("role@example.com", "admin");
      expect(await post(`/tickets/${id}/cancel`)).toBe(200);
      await accounts.remove("role@example.com");
    });

    it("does nothing in a project that is no longer configured", async () => {
      const api = await createApi({ ...options, isConfigured: () => false });
      const response = await call("POST", `/tickets/${await ticket()}/cancel`, {}, api);
      expect(response.statusCode).toBe(409);
      await api.close();
    });
  });

  it("says when it cannot read a project's tickets, and why only to administrators", async () => {
    const api = await createApi(options);
    const { rows } = await db.pool.query<{ id: string }>(
      "select id from projects where slug = 'shop'",
    );
    await db.pool.query(
      "insert into project_problems (project_id, reason) values ($1, 'Jira: fetch failed')",
      [rows[0]?.id],
    );
    const shop = async (headers?: Record<string, string>) =>
      (await call("GET", "/projects", headers ? { headers } : {}, api))
        .json()
        .projects.find(({ slug }: { slug: string }) => slug === "shop");
    expect((await shop()).problem).toEqual({
      reason: "Jira: fetch failed",
      since: expect.any(String),
    });
    const viewer = await login(
      "problem@example.com",
      await accounts.add("problem@example.com", "P", "viewer"),
    );
    expect((await shop({ cookie: viewer.cookie })).problem).toEqual({
      reason: null,
      since: expect.any(String),
    });
    await db.pool.query("delete from project_problems");
    expect((await shop()).problem).toBeNull();
    await api.close();
  });

  it("keeps internal errors to itself", async () => {
    const broken = { ...options, pool: { query: () => Promise.reject(new Error("secret host")) } };
    const api = await createApi(broken as never);
    const response = await call("GET", "/projects", {}, api);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "internal error" });
    await api.close();
  });

  describe("settings", () => {
    let api: FastifyInstance;
    const file = { scm: { github: { appId: "1" } } };

    beforeAll(async () => {
      const settings = new SettingsStore({
        pool: db.pool,
        file: asCode(file),
        source: "nightmill.yaml",
      });
      api = await createApi({ ...options, settings });
    });

    afterAll(async () => {
      await api?.close();
    });

    const put = (body: unknown, headers?: Record<string, string>) =>
      call("PUT", "/settings", { body, ...(headers ? { headers } : {}) }, api);

    it("shows the settings that count, and stores a change as a new version", async () => {
      const before = (await call("GET", "/settings", {}, api)).json();
      expect(before).toMatchObject({
        version: 0,
        locked: false,
        sources: { scm: "file", run: "default" },
        settings: { scm: file.scm, run: { cpus: 2 } },
        stored: {},
      });
      const change = { base: 0, settings: { run: { cpus: 3 } }, comment: " more room " };
      const stored = await put(change);
      expect(stored.statusCode).toBe(200);
      expect(stored.json()).toEqual({ version: 1 });

      const after = (await call("GET", "/settings", {}, api)).json();
      expect(after).toMatchObject({
        version: 1,
        sources: { run: "store" },
        settings: { run: { cpus: 3, memoryMb: 4096 } },
        stored: { run: { cpus: 3 } },
      });
      const versions = (await call("GET", "/settings/versions", {}, api)).json().versions;
      expect(versions).toEqual([
        {
          version: 1,
          author: "Jo@example.com",
          comment: "more room",
          createdAt: expect.any(String),
          settings: { run: { cpus: 3 } },
        },
      ]);
    });

    it("stores company roles in place of the defaults, but keeps those people have", async () => {
      expect((await call("GET", "/roles", {}, api)).json()).toMatchObject({ changeable: true });
      const qa = { title: "QA", access: "reviewer", gates: ["verification"], answers: false };
      const builtIn = await call("PUT", "/roles", { body: { roles: { admin: qa } } }, api);
      expect(builtIn.statusCode).toBe(400);
      expect(builtIn.json().error).toMatch(/built in/);

      await accounts.add("dev-role@example.com", "D", "developer");
      const inUse = await call("PUT", "/roles", { body: { roles: { qa } } }, api);
      expect(inUse.statusCode).toBe(409);
      expect(inUse.json().error).toBe(
        "people have developer: give them another role first, or keep it",
      );
      const kept = await call(
        "PUT",
        "/roles",
        { body: { roles: { qa, developer: { ...qa, title: "Engineer", gates: ["code"] } } } },
        api,
      );
      expect(kept.statusCode).toBe(200);
      const after = (await call("GET", "/settings", {}, api)).json();
      expect(after.stored.roles).toEqual({
        qa,
        developer: { ...qa, title: "Engineer", gates: ["code"] },
      });
      expect(after.sources.roles).toBe("store");
      await accounts.remove("dev-role@example.com");
    });

    it("refuses an old version, an invalid change, and what the file sets", async () => {
      const latest = (await call("GET", "/settings", {}, api)).json().version as number;
      const stale = await put({ base: latest - 1, settings: {} });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toMatch(/changed meanwhile/);
      const invalid = await put({ base: latest, settings: { run: { cpus: -1 } } });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error).toMatch(/run\.cpus/);
      const fixed = await put({ base: latest, settings: { scm: {} } });
      expect(fixed.statusCode).toBe(400);
      expect(fixed.json().error).toMatch(/nightmill\.yaml sets `scm`/);
      expect((await put({ base: latest })).statusCode).toBe(400);
    });

    it("is only for admins", async () => {
      const as = await login(
        "settings@example.com",
        await accounts.add("settings@example.com", "S", "reviewer"),
      );
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/settings", { headers }, api)).statusCode).toBe(403);
      expect((await call("GET", "/settings/versions", { headers }, api)).statusCode).toBe(403);
      expect((await put({ base: 0, settings: {} }, headers)).statusCode).toBe(403);
      expect((await call("GET", "/settings", { headers: { cookie: "" } }, api)).statusCode).toBe(
        401,
      );
      await accounts.remove("settings@example.com");
    });

    it("is not there without a settings store", async () => {
      expect((await call("GET", "/settings")).statusCode).toBe(404);
    });
  });

  describe("secrets", () => {
    let api: FastifyInstance;
    let store: SecretStore;
    const files = new Set(["github_private_key"]);

    beforeAll(async () => {
      store = new SecretStore({ pool: db.pool, key: randomBytes(32) });
      api = await createApi({
        ...options,
        secrets: {
          store,
          isFile: async (name) => files.has(name),
          needed: () => [
            { name: "oidc_client_secret", for: "Sign-in", optional: false },
            { name: "notifications_team", for: "Notifications to team", optional: false },
          ],
        },
      });
    });

    afterAll(async () => {
      await api?.close();
      await db.pool.query("delete from secrets");
    });

    it("sets and removes secrets, and never shows their values", async () => {
      const set = await call(
        "PUT",
        "/secrets/oidc_client_secret",
        { body: { value: "very secret" } },
        api,
      );
      expect(set.statusCode).toBe(204);
      expect((await store.get("oidc_client_secret"))?.reveal()).toBe("very secret");
      await call("PUT", "/secrets/github_private_key", { body: { value: "key" } }, api);

      const listed = await call("GET", "/secrets", {}, api);
      expect(listed.body).not.toContain("very secret");
      expect(listed.json()).toEqual({
        available: true,
        vault: false,
        // What the configuration uses, and whether it is there.
        needed: [
          {
            name: "oidc_client_secret",
            for: "Sign-in",
            optional: false,
            stored: true,
            file: false,
          },
          {
            name: "notifications_team",
            for: "Notifications to team",
            optional: false,
            stored: false,
            file: false,
          },
        ],
        secrets: [
          {
            name: "github_private_key",
            updatedAt: expect.any(String),
            updatedBy: "Jo@example.com",
            file: true,
          },
          {
            name: "oidc_client_secret",
            updatedAt: expect.any(String),
            updatedBy: "Jo@example.com",
            file: false,
          },
        ],
      });
      // One by name, such as a tracker's token a form asks for; a file counts too.
      expect((await call("GET", "/secrets/oidc_client_secret", {}, api)).json()).toEqual({
        name: "oidc_client_secret",
        available: true,
        stored: true,
        file: false,
        updatedAt: expect.any(String),
      });
      files.add("jira_api_token");
      expect((await call("GET", "/secrets/jira_api_token", {}, api)).json()).toEqual({
        name: "jira_api_token",
        available: true,
        stored: false,
        file: true,
        updatedAt: null,
      });
      files.delete("jira_api_token");
      expect((await call("GET", "/secrets/Bad-Name", {}, api)).statusCode).toBe(400);
      expect((await call("DELETE", "/secrets/oidc_client_secret", {}, api)).statusCode).toBe(204);
      expect((await call("DELETE", "/secrets/oidc_client_secret", {}, api)).statusCode).toBe(404);
    });

    it("refuses bad names and empty values, and is only for admins", async () => {
      const put = (name: string, value: string, headers?: Record<string, string>) =>
        call("PUT", `/secrets/${name}`, { body: { value }, ...(headers ? { headers } : {}) }, api);
      expect((await put("secrets_key", "x")).statusCode).toBe(400);
      expect((await put("nounderscore", "x")).statusCode).toBe(400);
      expect((await put("github_private_key", "")).statusCode).toBe(400);
      expect((await put("github_private_key", "  ")).statusCode).toBe(400);

      const as = await login(
        "secrets@example.com",
        await accounts.add("secrets@example.com", "S", "reviewer"),
      );
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/secrets", { headers }, api)).statusCode).toBe(403);
      expect((await put("github_private_key", "x", headers)).statusCode).toBe(403);
      expect(
        (await call("DELETE", "/secrets/github_private_key", { headers }, api)).statusCode,
      ).toBe(403);
      await accounts.remove("secrets@example.com");
    });

    it("says when secrets cannot be stored", async () => {
      const keyless = await createApi({
        ...options,
        secrets: {
          store: new SecretStore({ pool: db.pool, key: undefined }),
          isFile: async () => false,
        },
      });
      try {
        expect((await call("GET", "/secrets", {}, keyless)).json().available).toBe(false);
        const refused = await call(
          "PUT",
          "/secrets/github_private_key",
          { body: { value: "x" } },
          keyless,
        );
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toMatch(/setup\.sh/);
      } finally {
        await keyless.close();
      }
    });
  });

  describe("model access", () => {
    let api: FastifyInstance;
    const passed: unknown[] = [];
    let down = false;
    const sealed = { v: 1, key: "k", nonce: "n", data: "d" };

    beforeAll(async () => {
      api = await createApi({
        ...options,
        modelAccess: {
          status: async () => {
            if (down) throw new Error("connect ENOENT /run/nightmill/runner.sock");
            return {
              sealingKey: "public",
              credentials: { anthropic: { name: "anthropic_api_key", source: "missing" } },
            };
          },
          set: async (name, value) => {
            if (name === "anthropic_oauth_token") {
              throw new ModelAccessError(409, "the file anthropic_oauth_token exists and wins");
            }
            passed.push({ name, value });
          },
          setProvider: async (name, provider) => {
            if (name === "anthropic") throw new ModelAccessError(409, "the config file sets it");
            passed.push({ provider: name, value: provider });
          },
          removeProvider: async (name) => {
            passed.push({ removed: name });
          },
          models: async (name) => {
            if (name === "bedrock") {
              throw new ModelAccessError(
                404,
                "the model provider bedrock does not list its models",
              );
            }
            if (name === "down") throw new Error("socket closed");
            return ["gpt-5.6", "gpt-5.6-luna"];
          },
        },
      });
    });

    afterAll(async () => {
      await api?.close();
    });

    it("tells what to seal for, and passes the sealed credential on", async () => {
      const status = await call("GET", "/setup/model", {}, api);
      expect(status.json()).toEqual({
        sealingKey: "public",
        credentials: { anthropic: { name: "anthropic_api_key", source: "missing" } },
      });
      const set = await call("PUT", "/setup/model/anthropic_api_key", { body: { sealed } }, api);
      expect(set.statusCode).toBe(204);
      expect(passed).toEqual([{ name: "anthropic_api_key", value: sealed }]);
    });

    it("takes only something sealed, and says what went wrong", async () => {
      const plain = await call(
        "PUT",
        "/setup/model/anthropic_api_key",
        { body: { sealed: "sk-ant" } },
        api,
      );
      expect(plain.statusCode).toBe(400);
      const extra = await call(
        "PUT",
        "/setup/model/anthropic_api_key",
        { body: { sealed: { ...sealed, value: "sk" } } },
        api,
      );
      expect(extra.statusCode).toBe(400);
      expect(
        (await call("PUT", "/setup/model/Anthropic-Key", { body: { sealed } }, api)).statusCode,
      ).toBe(400);
      const file = await call(
        "PUT",
        "/setup/model/anthropic_oauth_token",
        { body: { sealed } },
        api,
      );
      expect(file.statusCode).toBe(409);
      expect(file.json().error).toBe("the file anthropic_oauth_token exists and wins");
      down = true;
      const unreachable = await call("GET", "/setup/model", {}, api);
      down = false;
      expect(unreachable.statusCode).toBe(502);
      // Not the socket's path.
      expect(unreachable.json().error).toBe(
        "the egress proxy cannot be reached: see the runner's log",
      );
    });

    it("sets up model providers, and keeps a record of where they go", async () => {
      passed.length = 0;
      const ollama = { kind: "custom", upstream: "http://ollama:11434/v1", credential: "none" };
      const set = await call("PUT", "/setup/model/providers/ollama", { body: ollama }, api);
      expect(set.statusCode).toBe(204);
      expect(passed).toEqual([{ provider: "ollama", value: ollama }]);
      const { rows } = await db.pool.query(
        "select action, details from audit_events where subject = 'ollama' order by id",
      );
      expect(rows).toEqual([{ action: "model_provider.set", details: ollama }]);

      const taken = await call(
        "PUT",
        "/setup/model/providers/anthropic",
        { body: { kind: "anthropic" } },
        api,
      );
      expect(taken.statusCode).toBe(409);
      expect(taken.json().error).toBe("the config file sets it");
      for (const [path, body] of [
        ["/setup/model/providers/Ollama", ollama],
        ["/setup/model/providers/ollama", { upstream: "http://x" }],
        ["/setup/model/providers/ollama", { kind: "custom", nested: { a: 1 } }],
      ] as const) {
        expect((await call("PUT", path, { body }, api)).statusCode).toBe(400);
      }

      expect((await call("DELETE", "/setup/model/providers/ollama", {}, api)).statusCode).toBe(204);
      expect(passed.at(-1)).toEqual({ removed: "ollama" });
    });

    it("lists the models of a provider", async () => {
      const list = (name: string, headers = {}) =>
        call("GET", `/setup/model/providers/${name}/models`, { headers }, api);
      expect((await list("openai")).json()).toEqual({ models: ["gpt-5.6", "gpt-5.6-luna"] });
      expect((await list("bedrock")).statusCode).toBe(404);
      expect((await list("down")).statusCode).toBe(502);
      expect((await list("Bad")).statusCode).toBe(400);
      const as = await login("l@example.com", await accounts.add("l@example.com", "L", "reviewer"));
      expect((await list("openai", { cookie: as.cookie })).statusCode).toBe(403);
    });

    it("is only for admins", async () => {
      const as = await login("m@example.com", await accounts.add("m@example.com", "M", "reviewer"));
      const headers = { cookie: as.cookie };
      expect(
        (await call("PUT", "/setup/model/providers/x", { body: { kind: "openai" }, headers }, api))
          .statusCode,
      ).toBe(403);
      expect((await call("GET", "/setup/model", { headers }, api)).statusCode).toBe(403);
      expect(
        (await call("PUT", "/setup/model/anthropic_api_key", { body: { sealed }, headers }, api))
          .statusCode,
      ).toBe(403);
      await accounts.remove("m@example.com");
    });
  });

  describe("setting up sign-in", () => {
    let api: FastifyInstance;
    let secretStore: SecretStore;
    let settingsStore: SettingsStore;
    const checked: string[] = [];
    let files = new Set<string>();

    const start = async (file: Record<string, unknown> = {}) => {
      await api?.close();
      await db.pool.query("delete from settings_versions");
      await db.pool.query("delete from secrets");
      secretStore = new SecretStore({ pool: db.pool, key: randomBytes(32) });
      settingsStore = new SettingsStore({
        pool: db.pool,
        file: asCode(file),
        source: "nightmill.yaml",
      });
      api = await createApi({
        ...options,
        settings: settingsStore,
        secrets: { store: secretStore, isFile: async (name) => files.has(name) },
        checkOidc: async ({ issuer }) => {
          checked.push(issuer);
          if (issuer.includes("down")) {
            throw new LoginError("unavailable", "cannot reach the provider: fetch failed");
          }
        },
      });
    };

    afterEach(() => {
      files = new Set();
      checked.length = 0;
    });

    afterAll(async () => {
      await api?.close();
      await db.pool.query("delete from secrets");
      await db.pool.query("delete from settings_versions");
    });

    const oidc = {
      name: "Keycloak",
      issuer: "https://login.example.com/realms/acme",
      clientId: "nightmill",
      roles: { admin: ["group:nightmill-admins"], viewer: ["everyone"] },
    };
    const put = (body: object) => call("PUT", "/setup/login", { body }, api);

    it("checks the provider, keeps the secret encrypted and stores the settings", async () => {
      await start();
      const answer = await put({ oidc, clientSecret: " s3cret " });
      expect(answer.statusCode).toBe(200);
      expect(checked).toEqual([oidc.issuer]);
      expect((await secretStore.get("oidc_client_secret"))?.reveal()).toBe("s3cret");
      expect(await settingsStore.latest()).toMatchObject({
        document: { login: { oidc } },
        comment: "sign-in through Keycloak",
      });
      // Changed again: the stored secret stays.
      expect((await put({ oidc: { ...oidc, name: "Login" } })).statusCode).toBe(200);
      const settingsView = (await call("GET", "/settings", {}, api)).json();
      expect(settingsView.settings.login.oidc.name).toBe("Login");
      expect(JSON.stringify(settingsView)).not.toContain("s3cret");
    });

    it("says what is wrong before it stores anything", async () => {
      await start();
      const missing = await put({ oidc });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error).toBe("enter the client secret");
      const down = await put({
        oidc: { ...oidc, issuer: "https://down.example.com" },
        clientSecret: "x",
      });
      expect(down.statusCode).toBe(400);
      expect(down.json().error).toBe("cannot reach the provider: fetch failed");
      const invalid = await put({
        oidc: { ...oidc, issuer: "http://login.example.com" },
        clientSecret: "x",
      });
      expect(invalid.statusCode).toBe(400);
      expect((await put({ oidc: { ...oidc, roles: {} }, clientSecret: "x" })).statusCode).toBe(400);
      expect(await secretStore.list()).toEqual([]);
      expect(await settingsStore.latest()).toBeUndefined();
      // A public client has no secret.
      expect((await put({ oidc: { ...oidc, publicClient: true } })).statusCode).toBe(200);
    });

    it("leaves sign-in that nightmill.yaml sets, and a secret file, alone", async () => {
      await start({ login: { oidc } });
      expect((await put({ oidc, clientSecret: "x" })).statusCode).toBe(409);
      await start();
      files = new Set(["oidc_client_secret"]);
      expect((await put({ oidc, clientSecret: "x" })).statusCode).toBe(409);
      // The file is the secret.
      expect((await put({ oidc })).statusCode).toBe(200);
    });

    it("is only for admins", async () => {
      await start();
      const as = await login("q@example.com", await accounts.add("q@example.com", "Q", "reviewer"));
      const answer = await call(
        "PUT",
        "/setup/login",
        { body: { oidc }, headers: { cookie: as.cookie } },
        api,
      );
      expect(answer.statusCode).toBe(403);
      await accounts.remove("q@example.com");
    });
  });

  describe("creating the GitHub App", () => {
    let api: FastifyInstance;
    let secretStore: SecretStore;
    let settingsStore: SettingsStore;
    const codes: string[] = [];
    let files = new Set<string>();

    beforeAll(async () => {
      await db.pool.query("delete from settings_versions");
      secretStore = new SecretStore({ pool: db.pool, key: randomBytes(32) });
      settingsStore = new SettingsStore({ pool: db.pool, file: {}, source: "nightmill.yaml" });
      api = await createApi({
        ...options,
        settings: settingsStore,
        secrets: { store: secretStore, isFile: async (name) => files.has(name) },
        convertManifest: async ({ code, apiUrl }) => {
          codes.push(`${apiUrl} ${code}`);
          if (code === "bad") throw new Error("GitHub did not create the app: expired");
          return {
            id: 42,
            slug: "nightmill-abc",
            pem: "-----BEGIN RSA PRIVATE KEY-----",
            htmlUrl: "https://github.com/apps/nightmill-abc",
            owner: "acme",
            webhookSecret: "whsec-1",
          };
        },
      });
    });

    afterAll(async () => {
      await api?.close();
      await db.pool.query("delete from secrets");
      await db.pool.query("delete from settings_versions");
    });

    const start = (body: object = {}) => call("POST", "/setup/github", { body }, api);
    const back = (query: string) =>
      call("GET", `/setup/github/callback?${query}`, { headers: { cookie: "" } }, api);

    it("sends the manifest to GitHub, and stores the app it gets back", async () => {
      const started = await start({ organization: "acme" });
      expect(started.statusCode).toBe(200);
      const { action, manifest } = started.json();
      const url = new URL(action);
      expect(url.origin + url.pathname).toBe(
        "https://github.com/organizations/acme/settings/apps/new",
      );
      const state = url.searchParams.get("state") as string;
      expect(state).toMatch(/^[\w-]{32}$/);
      expect(JSON.parse(manifest)).toMatchObject({
        name: expect.stringMatching(/^nightmill-[0-9a-f]{6}$/),
        public: false,
        redirect_url: "http://localhost:7080/api/v1/setup/github/callback",
        hook_attributes: { active: false },
        default_permissions: { contents: "write", pull_requests: "write" },
      });
      expect(JSON.parse(manifest).default_permissions.workflows).toBeUndefined();

      // Without a session: the browser comes from GitHub.
      const done = await back(`code=abc123&state=${state}`);
      expect(done.statusCode).toBe(303);
      expect(done.headers.location).toBe("https://github.com/apps/nightmill-abc/installations/new");
      expect(codes).toEqual(["https://api.github.com abc123"]);
      expect((await secretStore.get("github_private_key"))?.reveal()).toContain("PRIVATE KEY");
      expect((await secretStore.get("github_webhook_secret"))?.reveal()).toBe("whsec-1");
      const latest = await settingsStore.latest();
      expect(latest).toMatchObject({
        document: { scm: { github: { appId: "42" } } },
        authorName: "Jo@example.com",
        comment: "GitHub App nightmill-abc created",
      });
      // The state works once.
      expect((await back(`code=abc123&state=${state}`)).headers.location).toBe(
        "/setup?github=expired",
      );
    });

    it("says when it did not work, and for GitHub Enterprise Server uses its host", async () => {
      expect((await back("code=x&state=unknown")).headers.location).toBe("/setup?github=expired");
      const ghe = new URL((await start({ host: "GHE.example.com" })).json().action);
      expect(ghe.origin + ghe.pathname).toBe("https://ghe.example.com/settings/apps/new");
      const failed = await back(`code=bad&state=${ghe.searchParams.get("state")}`);
      expect(failed.headers.location).toBe("/setup?github=failed");
      expect(codes.at(-1)).toBe("https://ghe.example.com/api/v3 bad");
      expect((await start({ organization: "no/slash" })).statusCode).toBe(400);
    });

    it("refuses when the key would not count, and is only for admins", async () => {
      files = new Set(["github_private_key"]);
      const refused = await start();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/would win/);
      files = new Set();
      const as = await login(
        "gh@example.com",
        await accounts.add("gh@example.com", "G", "reviewer"),
      );
      expect(
        (await call("POST", "/setup/github", { body: {}, headers: { cookie: as.cookie } }, api))
          .statusCode,
      ).toBe(403);
      await accounts.remove("gh@example.com");
    });
  });

  describe("adding projects", () => {
    let api: FastifyInstance;
    const created: unknown[] = [];
    const changed: unknown[] = [];
    const proposed: unknown[] = [];
    const removed: string[] = [];

    beforeAll(async () => {
      api = await createApi({
        ...options,
        projectSetup: {
          repositories: async () => [
            { scm: "github", repository: "github.com/acme/shop", private: true, project: null },
          ],
          create: async (input, author) => {
            created.push({ input, author });
            if (input.slug === "taken")
              throw new ProjectSetupError("there is a project taken already", "invalid");
            if (input.slug === "down") throw new Error("GitHub is down");
            if (input.slug === "late")
              throw new SettingsError("someone changed the settings meanwhile", "conflict");
            return { slug: input.slug, pullRequest: "https://github.com/acme/shop/pull/1" };
          },
          overview: async () => ({ projects: [], changeable: true, source: "store" }),
          remove: async (slug) => {
            removed.push(slug);
          },
          proposeFactory: async (slug, change) => {
            proposed.push({ slug, change });
            return { pullRequest: "https://github.com/acme/shop/pull/2", changes: ["x"] };
          },
          ownFlow: async (slug) => {
            if (slug !== "shop")
              throw new ProjectSetupError(`there is no project ${slug}`, "invalid");
            return { stages: { build: { agent: "developer" } }, edges: null, takes: null };
          },
          update: async (slug, change, author) => {
            changed.push({ slug, change, author });
            if (slug === "file") {
              throw new ProjectSetupError(
                "nightmill.yaml sets the projects: change it there",
                "conflict",
              );
            }
          },
        },
      });
    });

    afterAll(async () => {
      await api?.close();
    });

    const project = {
      repository: "github.com/acme/shop",
      scm: "github",
      slug: "shop",
      tracker: "github",
      preset: "direct",
      autonomy: "none",
    };

    it("lists repositories and adds a project in the name of who asked", async () => {
      const listed = await call("GET", "/setup/repositories", {}, api);
      expect(listed.json().repositories).toHaveLength(1);
      const added = await call("POST", "/projects", { body: project }, api);
      expect(added.json()).toEqual({
        slug: "shop",
        pullRequest: "https://github.com/acme/shop/pull/1",
      });
      expect(created.at(-1)).toMatchObject({ author: { name: "Jo@example.com" } });
    });

    it("says why it did not work", async () => {
      expect(
        (await call("POST", "/projects", { body: { ...project, slug: "Bad Name" } }, api))
          .statusCode,
      ).toBe(400);
      expect(
        (await call("POST", "/projects", { body: { ...project, preset: "magic" } }, api))
          .statusCode,
      ).toBe(400);
      const taken = await call("POST", "/projects", { body: { ...project, slug: "taken" } }, api);
      expect(taken.statusCode).toBe(400);
      expect(taken.json().error).toMatch(/taken already/);
      const down = await call("POST", "/projects", { body: { ...project, slug: "down" } }, api);
      expect(down.statusCode).toBe(502);
      expect(down.json().error).toBe("the code host: GitHub is down");
      const late = await call("POST", "/projects", { body: { ...project, slug: "late" } }, api);
      expect(late.statusCode).toBe(409);
    });

    it("shows and changes projects", async () => {
      expect((await call("GET", "/setup/projects", {}, api)).json()).toEqual({
        projects: [],
        changeable: true,
        source: "store",
      });
      const body = { name: "Shop", budget: { monthUsd: 20 }, roles: { developer: ["everyone"] } };
      const done = await call("PUT", "/setup/projects/shop", { body }, api);
      expect(done.json()).toEqual({ restart: true });
      expect(changed.at(-1)).toEqual({
        slug: "shop",
        change: body,
        author: expect.objectContaining({ name: "Jo@example.com" }),
      });
      const wrong = { tracker: "redmine" };
      expect((await call("PUT", "/setup/projects/shop", { body: wrong }, api)).statusCode).toBe(
        400,
      );
      const file = await call("PUT", "/setup/projects/file", { body: { name: "x" } }, api);
      expect(file.statusCode).toBe(409);

      // Not while nightmill works on one of its tickets.
      const { rows } = await db.pool.query<{ id: string }>(
        `insert into tickets (org_id, project_id, tracker, external_id, title, status)
         values ($1, $2, 'git', 'remove-1', 'Busy', 'running') returning id`,
        [ids.org, ids.project],
      );
      const busy = await call("DELETE", "/setup/projects/shop", {}, api);
      expect(busy.statusCode).toBe(409);
      expect(busy.json().error).toMatch(/working on \d+ tickets? of shop/);
      await db.pool.query("delete from tickets where id = $1", [rows[0]?.id]);
      expect((await call("DELETE", "/setup/projects/blog", {}, api)).json()).toEqual({
        restart: true,
      });
      expect(removed).toEqual(["blog"]);

      const factory = { stages: { build: { gate: "review" } }, risk: { autoMerge: false } };
      const pr = await call("POST", "/setup/projects/shop/factory", { body: factory }, api);
      expect(pr.json()).toEqual({
        pullRequest: "https://github.com/acme/shop/pull/2",
        changes: ["x"],
      });
      expect(proposed).toEqual([{ slug: "shop", change: factory }]);
      const bad = { stages: { build: { gate: "sometimes" } } };
      expect(
        (await call("POST", "/setup/projects/shop/factory", { body: bad }, api)).statusCode,
      ).toBe(400);
      // Its own flow, to change in the editor and propose as a whole.
      expect((await call("GET", "/setup/projects/shop/flow", {}, api)).json()).toEqual({
        stages: { build: { agent: "developer" } },
        edges: null,
        takes: null,
      });
      expect((await call("GET", "/setup/projects/none/flow", {}, api)).statusCode).toBe(400);
      const flow = {
        flow: { stages: { build: { agent: "developer" } }, edges: ["start -> build"] },
      };
      expect(
        (await call("POST", "/setup/projects/shop/factory", { body: flow }, api)).statusCode,
      ).toBe(200);
      expect(proposed.at(-1)).toEqual({ slug: "shop", change: flow });
    });

    it("is only for admins", async () => {
      const as = await login("p@example.com", await accounts.add("p@example.com", "P", "reviewer"));
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/setup/projects", { headers }, api)).statusCode).toBe(403);
      expect(
        (await call("PUT", "/setup/projects/shop", { body: { name: "x" }, headers }, api))
          .statusCode,
      ).toBe(403);
      expect((await call("DELETE", "/setup/projects/shop", { headers }, api)).statusCode).toBe(403);
      expect((await call("GET", "/setup/repositories", { headers }, api)).statusCode).toBe(403);
      expect((await call("POST", "/projects", { body: project, headers }, api)).statusCode).toBe(
        403,
      );
      await accounts.remove("p@example.com");
    });
  });

  describe("people", () => {
    it("lists, adds, changes and removes accounts", async () => {
      const added = await call("POST", "/users", {
        body: { email: "new@example.com", name: "New", role: "viewer" },
      });
      expect(added.statusCode).toBe(201);
      const first = added.json().password as string;
      expect((await login("new@example.com", first)).cookie).not.toBe("");

      const list = (await call("GET", "/users")).json().users as { email: string }[];
      expect(list).toContainEqual(
        expect.objectContaining({
          email: "new@example.com",
          name: "New",
          role: "viewer",
          login: "password",
        }),
      );

      const as = (await login("new@example.com", first)).cookie;
      expect((await call("GET", "/users", { headers: { cookie: as } })).statusCode).toBe(403);
      expect(
        (await call("PUT", "/users/new%40example.com/role", { body: { role: "admin" } }))
          .statusCode,
      ).toBe(204);
      expect((await call("GET", "/users", { headers: { cookie: as } })).statusCode).toBe(200);

      const reset = await call("POST", "/users/new%40example.com/password");
      expect(reset.statusCode).toBe(200);
      expect((await call("GET", "/session", { headers: { cookie: as } })).statusCode).toBe(401);
      expect((await login("new@example.com", first)).cookie).toBe("");
      const second = reset.json().password as string;
      expect((await login("new@example.com", second)).cookie).not.toBe("");

      expect((await call("DELETE", "/users/new%40example.com")).statusCode).toBe(204);
      expect((await login("new@example.com", second)).cookie).toBe("");
      expect((await call("DELETE", "/users/new%40example.com")).json().error).toMatch(/no account/);
    });

    it("refuses mistakes, and changes to one's own account", async () => {
      expect(
        (await call("POST", "/users", { body: { email: "nope", role: "viewer" } })).json().error,
      ).toMatch(/not an e-mail address/);
      expect(
        (await call("POST", "/users", { body: { email: "x@example.com", role: "owner" } }))
          .statusCode,
      ).toBe(400);
      expect(
        (await call("POST", "/users", { body: { email: "jo@example.com", role: "viewer" } })).json()
          .error,
      ).toMatch(/has an account already/);
      for (const [method, url, body] of [
        ["PUT", "/users/JO%40example.com/role", { role: "viewer" }],
        ["POST", "/users/jo%40example.com/password", undefined],
        ["DELETE", "/users/jo%40example.com", undefined],
      ] as const) {
        const response = await call(method, url, body === undefined ? {} : { body });
        expect(response.statusCode).toBe(400);
        expect(response.json().error).toMatch(/another administrator/);
      }
    });

    it("keeps at least one administrator", async () => {
      // Every administrator but Jo goes; Jo, the last, stays.
      const admins = (await accounts.list()).filter(
        ({ role, email }) => role === "admin" && email.toLowerCase() !== "jo@example.com",
      );
      for (const { email } of admins) await accounts.remove(email, { keepAnAdmin: true });
      await expect(accounts.remove("jo@example.com", { keepAnAdmin: true })).rejects.toThrow(
        /at least one administrator/,
      );
      await expect(
        accounts.setRole("jo@example.com", "reviewer", { keepAnAdmin: true }),
      ).rejects.toThrow(/at least one administrator/);
      expect((await call("GET", "/session")).json().role).toBe("admin");
    });
  });

  describe("API tokens", () => {
    const bearer = (token: string) => ({ authorization: `Bearer ${token}`, cookie: "" });

    it("are made by administrators, shown once, and reach only what scripts need", async () => {
      const made = await call("POST", "/tokens", {
        body: { name: "ci", role: "reviewer", days: 30 },
      });
      expect(made.statusCode).toBe(201);
      const { token, ...view } = made.json() as { token: string; name: string; role: string };
      expect(token).toMatch(/^nmt_[A-Za-z0-9_-]{43}$/);
      expect(view).toMatchObject({ name: "ci", role: "reviewer", lastUsedAt: null });
      const listed = (await call("GET", "/tokens")).json().tokens as object[];
      expect(listed).toEqual([expect.objectContaining({ name: "ci", role: "reviewer" })]);
      expect(JSON.stringify(listed)).not.toContain(token);
      // One name at a time.
      expect(
        (await call("POST", "/tokens", { body: { name: "ci", role: "viewer", days: 30 } }))
          .statusCode,
      ).toBe(400);

      expect((await call("GET", "/tickets", { headers: bearer(token) })).statusCode).toBe(200);
      expect((await call("GET", "/session", { headers: bearer(token) })).json()).toMatchObject({
        role: "reviewer",
      });
      // As a reviewer it decides gates, in its own name.
      const id = await ticket();
      await toGate(id);
      const decided = await call("POST", `/tickets/${id}/decision`, {
        body: approve("implement").body,
        headers: bearer(token),
      });
      expect(decided.statusCode).toBe(200);
      expect((decided.json() as TicketDetailView).history.at(-1)?.actor).toEqual({
        type: "user",
        name: "token:ci",
      });
      // Not what its role does not allow, and never what manages nightmill.
      expect(
        (await call("POST", `/tickets/${id}/cancel`, { headers: bearer(token) })).statusCode,
      ).toBe(403);
      for (const [method, url] of [
        ["GET", "/users"],
        ["GET", "/tokens"],
        ["POST", "/tokens"],
        ["GET", "/secrets"],
        ["GET", "/settings"],
        ["GET", "/audit"],
        ["DELETE", "/session"],
      ] as const) {
        expect((await call(method, url, { headers: bearer(token) })).statusCode, url).toBe(403);
      }
      expect((await call("GET", "/tokens", { headers: bearer(token) })).json().error).toContain(
        "API tokens cannot do this",
      );
    });

    it("read the audit log, and nothing else, with the role audit, for a SIEM", async () => {
      const made = await call("POST", "/tokens", {
        body: { name: "siem", role: "audit", days: 30 },
      });
      expect(made.statusCode).toBe(201);
      expect(made.json()).toMatchObject({ name: "siem", role: "audit" });
      const headers = bearer(made.json().token);
      const exported = await call("GET", "/audit/export?after=0", { headers });
      expect(exported.statusCode).toBe(200);
      expect(exported.json().entries).toContainEqual(
        expect.objectContaining({ action: "api_token.created", subject: "siem" }),
      );
      expect((await call("GET", "/audit/verify", { headers })).json()).toMatchObject({ ok: true });
      for (const [method, url] of [
        ["GET", "/audit"],
        ["GET", "/audit/forwarding"],
        ["GET", "/tickets"],
        ["GET", "/projects"],
        ["GET", "/metrics"],
        ["GET", "/session"],
        ["GET", "/tokens"],
      ] as const) {
        const answer = await call(method, url, { headers });
        expect(answer.statusCode, url).toBe(403);
        expect(answer.json().error).toBe("an audit token only reads the audit log");
      }
      // Other tokens, even an administrator's, still never read it.
      const admin = await call("POST", "/tokens", {
        body: { name: "ops", role: "admin", days: 30 },
      });
      expect(
        (await call("GET", "/audit/export", { headers: bearer(admin.json().token) })).statusCode,
      ).toBe(403);
      expect((await call("GET", "/audit/forwarding")).json()).toEqual({ targets: [] });
      for (const name of ["siem", "ops"]) {
        expect((await call("DELETE", `/tokens/${name}`)).statusCode).toBe(204);
      }
    });

    it("sign in a command line through the browser, as the person who confirms it", async () => {
      const started = await call("POST", "/cli/logins", {
        body: { name: "Ada's Laptop" },
        headers: { cookie: "" },
      });
      expect(started.statusCode).toBe(201);
      const { id, secret, code, url } = started.json();
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(url).toBe(`http://${HOST}/cli-login?code=${code}`);
      const poll = (given = secret) =>
        call("POST", `/cli/logins/${id}/token`, {
          body: { secret: given },
          headers: { cookie: "" },
        });
      expect((await poll()).statusCode).toBe(202);
      expect((await poll("not the secret")).statusCode).toBe(404);
      // Only someone signed in sees and confirms it.
      expect(
        (await call("GET", `/cli/logins/${code}`, { headers: { cookie: "" } })).statusCode,
      ).toBe(401);
      expect((await call("GET", `/cli/logins/${code}`)).json()).toMatchObject({
        name: "cli-ada-s-laptop",
      });
      expect(
        (await call("POST", `/cli/logins/${code}`, { body: { approve: true } })).statusCode,
      ).toBe(204);
      // Once.
      expect(
        (await call("POST", `/cli/logins/${code}`, { body: { approve: true } })).statusCode,
      ).toBe(404);
      const picked = await poll();
      expect(picked.statusCode).toBe(200);
      const { token, email } = picked.json();
      expect(email).toBe("Jo@example.com");
      expect((await poll()).statusCode).toBe(404);

      // It acts as the person: their name, their role.
      expect((await call("GET", "/session", { headers: bearer(token) })).json()).toMatchObject({
        user: expect.objectContaining({ email: "Jo@example.com" }),
        role: "admin",
      });
      const ticketId = await ticket();
      expect(
        (await call("POST", `/tickets/${ticketId}/cancel`, { headers: bearer(token) })).statusCode,
      ).toBe(200);
      const history = (await call("GET", `/tickets/${ticketId}`)).json().history as {
        actor: { name: string };
      }[];
      expect(history.at(-1)?.actor.name).toBe("Jo");
      // Only where tokens go: never managing nightmill, nor signing in more command lines.
      for (const [method, path] of [
        ["GET", "/users"],
        ["GET", "/settings"],
        ["GET", "/session/tokens"],
        ["POST", "/cli/logins/ABCD-EFGH"],
      ] as const) {
        expect((await call(method, path, { headers: bearer(token) })).statusCode, path).toBe(403);
      }
      // Theirs to see and revoke, not the organization's.
      const mine = (await call("GET", "/session/tokens")).json().tokens;
      expect(mine).toEqual([expect.objectContaining({ name: "cli-ada-s-laptop" })]);
      expect((await call("GET", "/tokens")).json().tokens).not.toContainEqual(
        expect.objectContaining({ name: "cli-ada-s-laptop" }),
      );
      // Signing out with itself.
      expect((await call("DELETE", "/session/token", { headers: bearer(token) })).statusCode).toBe(
        204,
      );
      expect((await call("GET", "/session", { headers: bearer(token) })).statusCode).toBe(401);
    });

    it("let an assistant act as the person through MCP, once they allow it", async () => {
      const raw = (
        method: "GET" | "POST",
        url: string,
        init: { body?: string | object; headers?: Record<string, string> } = {},
      ) =>
        app.inject({
          method,
          url,
          headers: { host: HOST, ...init.headers },
          ...(init.body === undefined ? {} : { payload: init.body }),
        } satisfies InjectOptions);
      // Without a token, it says where to sign in (RFC 9728), and that leads to nightmill.
      const bare = await call("POST", "/mcp", {
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: { cookie: "" },
      });
      expect(bare.statusCode).toBe(401);
      expect(bare.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="http://${HOST}/.well-known/oauth-protected-resource/api/v1/mcp"`,
      );
      const resource = (
        await raw("GET", "/.well-known/oauth-protected-resource/api/v1/mcp")
      ).json();
      expect(resource).toMatchObject({
        resource: `http://${HOST}/api/v1/mcp`,
        authorization_servers: [`http://${HOST}`],
      });
      const server = (await raw("GET", "/.well-known/oauth-authorization-server")).json();
      expect(server).toMatchObject({
        issuer: `http://${HOST}`,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });

      // An app signs up by itself; only safe addresses to go back to.
      expect(
        (
          await raw("POST", "/oauth/register", {
            body: { client_name: "Evil", redirect_uris: ["javascript:alert(1)"] },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await raw("POST", "/oauth/register", {
            body: { client_name: "Evil", redirect_uris: ["http://evil.example/callback"] },
          })
        ).statusCode,
      ).toBe(400);
      const registered = await raw("POST", "/oauth/register", {
        body: { client_name: "Claude Code", redirect_uris: ["http://localhost:33418/callback"] },
      });
      expect(registered.statusCode).toBe(201);
      const clientId: string = registered.json().client_id;

      const verifier = "v".repeat(20) + randomBytes(24).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const authorize = (redirect = "http://localhost:51000/callback", method = "S256") =>
        raw(
          "GET",
          `/oauth/authorize?${new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            code_challenge: challenge,
            code_challenge_method: method,
            state: "xyz",
          })}`,
        );
      // Not elsewhere than it signed up with: the browser stays at nightmill.
      expect((await authorize("https://evil.example/callback")).statusCode).toBe(400);
      // Without PKCE's S256, back to the app with a refusal.
      const plain = await authorize(undefined, "plain");
      expect(plain.statusCode).toBe(302);
      expect(plain.headers.location).toContain("error=access_denied");
      // Another port on the computer itself is fine (RFC 8252).
      const started = await authorize();
      expect(started.statusCode).toBe(302);
      const request = new URL(String(started.headers.location), `http://${HOST}`).searchParams.get(
        "request",
      );
      expect(started.headers.location).toMatch(/^\/connect\?request=/);

      // The person, signed in, sees what asks and allows it.
      expect(
        (await call("GET", `/oauth/requests/${request}`, { headers: { cookie: "" } })).statusCode,
      ).toBe(401);
      expect((await call("GET", `/oauth/requests/${request}`)).json()).toMatchObject({
        client: "Claude Code",
        redirectUri: "http://localhost:51000/callback",
      });
      const allowed = await call("POST", `/oauth/requests/${request}`, { body: { approve: true } });
      const back = new URL(allowed.json().redirect);
      expect(back.origin + back.pathname).toBe("http://localhost:51000/callback");
      expect(back.searchParams.get("state")).toBe("xyz");
      const code = back.searchParams.get("code") ?? "";
      // Once.
      expect(
        (await call("POST", `/oauth/requests/${request}`, { body: { approve: true } })).statusCode,
      ).toBe(404);

      const exchange = (given: Record<string, string>) =>
        raw("POST", "/oauth/token", {
          body: new URLSearchParams(given).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" },
        });
      const grant = {
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://localhost:51000/callback",
        client_id: clientId,
      };
      // The wrong verifier uses the code up: nobody who only saw the code gets a token.
      const stolen = await exchange({ ...grant, code_verifier: "w".repeat(43) });
      expect(stolen.json().error).toBe("invalid_grant");
      expect((await exchange({ ...grant, code_verifier: verifier })).json().error).toBe(
        "invalid_grant",
      );

      // Again, properly.
      const again = await authorize();
      const id = new URL(String(again.headers.location), `http://${HOST}`).searchParams.get(
        "request",
      );
      const redirect = (
        await call("POST", `/oauth/requests/${id}`, { body: { approve: true } })
      ).json().redirect;
      const fresh = new URL(redirect).searchParams.get("code") ?? "";
      const issued = await exchange({ ...grant, code: fresh, code_verifier: verifier });
      expect(issued.statusCode).toBe(200);
      expect(issued.headers["cache-control"]).toBe("no-store");
      const { access_token: token, token_type } = issued.json();
      expect(token_type).toBe("Bearer");
      expect((await exchange({ ...grant, code: fresh, code_verifier: verifier })).statusCode).toBe(
        400,
      );

      // Never with the browser's session: a web page could drive it as the person.
      const withCookie = await call("POST", "/mcp", {
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect(withCookie.statusCode).toBe(401);
      expect(withCookie.headers["www-authenticate"]).toContain("resource_metadata=");
      // MCP, as the person.
      const mcp = (message: object) =>
        call("POST", "/mcp", { body: { jsonrpc: "2.0", ...message }, headers: bearer(token) });
      const init = await mcp({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } },
      });
      expect(init.json().result).toMatchObject({
        protocolVersion: "2025-06-18",
        serverInfo: { name: "nightmill" },
      });
      expect((await mcp({ method: "notifications/initialized" })).statusCode).toBe(202);
      const tools = (await mcp({ id: 2, method: "tools/list" })).json().result.tools as {
        name: string;
        annotations: { readOnlyHint: boolean };
      }[];
      expect(tools.find((tool) => tool.name === "approve")?.annotations.readOnlyHint).toBe(false);
      expect(tools.find((tool) => tool.name === "needs_me")?.annotations.readOnlyHint).toBe(true);
      const tool = async (name: string, args: object = {}) =>
        (await mcp({ id: 3, method: "tools/call", params: { name, arguments: args } })).json()
          .result as { content: { text: string }[]; isError: boolean };
      expect(JSON.parse((await tool("whoami")).content[0]?.text ?? "")).toMatchObject({
        user: expect.objectContaining({ email: "Jo@example.com" }),
      });
      const waiting = await ticket();
      await toGate(waiting);
      const needs = JSON.parse((await tool("needs_me")).content[0]?.text ?? "[]") as {
        id: string;
        ticket: string;
      }[];
      const mine = needs.find((each) => each.id === waiting);
      expect(mine?.ticket).toMatch(/\/t-\d+$/);
      // Sending back needs a reason; then it goes back, in the person's name.
      expect((await tool("request_changes", { ticket: mine?.ticket, message: " " })).isError).toBe(
        true,
      );
      const approved = await tool("approve", { ticket: waiting, comment: "Fine." });
      expect(approved.isError).toBe(false);
      const history = (await call("GET", `/tickets/${waiting}`)).json().history as {
        actor: { name: string };
      }[];
      expect(history.at(-1)?.actor.name).toBe("Jo");
      expect((await tool("get_ticket", { ticket: "nope/none" })).isError).toBe(true);
      expect((await mcp({ id: 4, method: "nope" })).json().error.code).toBe(-32601);

      // Listed among the person's tokens, to revoke; its name tells the app and the computer.
      const names = (await call("GET", "/session/tokens"))
        .json()
        .tokens.map((each: { name: string }) => each.name);
      expect(names).toContainEqual(expect.stringMatching(/^mcp\.claude-code\.[0-9a-f]{6}$/));
      // Refusing sends the app back with a refusal and no code.
      const refused = await authorize();
      const other = new URL(String(refused.headers.location), `http://${HOST}`).searchParams.get(
        "request",
      );
      const denied = (
        await call("POST", `/oauth/requests/${other}`, { body: { approve: false } })
      ).json().redirect;
      expect(new URL(denied).searchParams.get("error")).toBe("access_denied");
      expect(new URL(denied).searchParams.get("code")).toBeNull();
      // A token cannot let more apps in.
      const third = await authorize();
      const thirdId = new URL(String(third.headers.location), `http://${HOST}`).searchParams.get(
        "request",
      );
      expect(
        (
          await call("POST", `/oauth/requests/${thirdId}`, {
            body: { approve: true },
            headers: bearer(token),
          })
        ).statusCode,
      ).toBe(403);
    });

    it("say where a sign-in comes from, through a proxy only if trusted", async () => {
      const from = async (api: FastifyInstance) => {
        const { code } = (
          await call(
            "POST",
            "/cli/logins",
            { body: { name: "box" }, headers: { cookie: "", "x-forwarded-for": "203.0.113.5" } },
            api,
          )
        ).json();
        return (await call("GET", `/cli/logins/${code}`, {}, api)).json().address;
      };
      expect(await from(app)).toBe("127.0.0.1");
      const behindProxy = await createApi({ ...options, trustedProxies: 1 });
      try {
        expect(await from(behindProxy)).toBe("203.0.113.5");
      } finally {
        await behindProxy.close();
      }
    });

    it("of a person follow their roles, and can be refused or revoked", async () => {
      const email = "cli-person@example.com";
      const person = await login(email, await accounts.add(email, "Cli Person", "reviewer"));
      const signIn = async (approve: boolean) => {
        const { id, secret, code } = (
          await call("POST", "/cli/logins", { body: { name: "box" }, headers: { cookie: "" } })
        ).json();
        await call("POST", `/cli/logins/${code}`, {
          body: { approve },
          headers: { cookie: person.cookie },
        });
        return call("POST", `/cli/logins/${id}/token`, {
          body: { secret },
          headers: { cookie: "" },
        });
      };
      expect((await signIn(false)).statusCode).toBe(403);
      const token = (await signIn(true)).json().token as string;
      expect((await call("GET", "/session", { headers: bearer(token) })).json().role).toBe(
        "reviewer",
      );
      expect(
        (await call("PUT", `/users/${email}/role`, { body: { role: "viewer" } })).statusCode,
      ).toBe(204);
      expect((await call("GET", "/session", { headers: bearer(token) })).json().role).toBe(
        "viewer",
      );
      // Signing in again on the same computer replaces it.
      const again = (await signIn(true)).json().token as string;
      expect((await call("GET", "/session", { headers: bearer(token) })).statusCode).toBe(401);
      const [only] = (
        await call("GET", "/session/tokens", { headers: { cookie: person.cookie } })
      ).json().tokens;
      expect((await call("DELETE", `/session/tokens/${only.id}`)).statusCode).toBe(404); // not the admin's
      expect(
        (await call("DELETE", `/session/tokens/${only.id}`, { headers: { cookie: person.cookie } }))
          .statusCode,
      ).toBe(204);
      expect((await call("GET", "/session", { headers: bearer(again) })).statusCode).toBe(401);
    });

    it("are refused when wrong, revoked or expired, and never fall back to the cookie", async () => {
      const make = async (name: string) =>
        (await call("POST", "/tokens", { body: { name, role: "admin", days: 1 } })).json()
          .token as string;
      const token = await make("deploy");
      const asAdminToo = { authorization: "Bearer nmt_wrong", cookie };
      expect((await call("GET", "/tickets", { headers: asAdminToo })).statusCode).toBe(401);
      // Another `Authorization`, such as a proxy's, leaves the cookie to decide.
      expect(
        (await call("GET", "/tickets", { headers: { authorization: "Basic eDp5", cookie } }))
          .statusCode,
      ).toBe(200);
      expect(
        (
          await call("GET", "/tickets", {
            headers: { authorization: "Bearer eyJ.x.y", cookie: "" },
          })
        ).statusCode,
      ).toBe(401);
      expect((await call("DELETE", "/tokens/deploy")).statusCode).toBe(204);
      expect((await call("DELETE", "/tokens/deploy")).statusCode).toBe(404);
      expect((await call("GET", "/tickets", { headers: bearer(token) })).statusCode).toBe(401);
      // Its name is free again.
      const old = await make("deploy");
      await db.pool.query(
        "update api_tokens set expires_at = now() - interval '1 second' where name = 'deploy' and revoked_at is null",
      );
      expect((await call("GET", "/tickets", { headers: bearer(old) })).statusCode).toBe(401);
      expect((await call("GET", "/tokens")).json().tokens).not.toContainEqual(
        expect.objectContaining({ name: "deploy" }),
      );
      for (const body of [
        { name: "Deploy", role: "admin", days: 1 },
        { name: "x", role: "admin", days: 0 },
        { name: "x", role: "admin", days: 367 },
        { name: "x", role: "owner", days: 1 },
      ]) {
        expect((await call("POST", "/tokens", { body })).statusCode).toBe(400);
      }
      const audit = (await call("GET", "/audit")).json().events as {
        action: string;
        subject: string;
      }[];
      expect(
        audit.filter(({ subject }) => subject === "deploy").map(({ action }) => action),
      ).toEqual(["api_token.created", "api_token.revoked", "api_token.created"]);
    });

    it("are for administrators only", async () => {
      const added = await call("POST", "/users", {
        body: { email: "rev@example.com", role: "reviewer" },
      });
      const as = (await login("rev@example.com", added.json().password as string)).cookie;
      expect((await call("GET", "/tokens", { headers: { cookie: as } })).statusCode).toBe(403);
      expect(
        (
          await call("POST", "/tokens", {
            body: { name: "mine", role: "viewer", days: 1 },
            headers: { cookie: as },
          })
        ).statusCode,
      ).toBe(403);
    });
  });

  describe("roles in projects", () => {
    it("give more in their project than elsewhere, by address or by the provider's groups", async () => {
      const added = await call("POST", "/users", {
        body: { email: "pv@example.com", role: "viewer" },
      });
      const pv = (await login("pv@example.com", added.json().password as string)).cookie;
      const login2 = await accounts.loginWith({
        issuer: "https://login.example.com",
        subject: "dev-1",
        email: "dev@example.com",
        name: "Dev",
        roles: ["viewer"],
        groups: ["shop-devs"],
      });
      const dev = `nightmill=${(login2 as { token: string }).token}`;
      let rules: Record<string, Record<string, string[]>> = {
        shop: { reviewer: ["user:PV@example.com"], admin: ["group:shop-devs"] },
      };
      const api = await createApi({ ...options, projectRoles: () => rules });
      const as = (cookieOf: string) => ({ headers: { cookie: cookieOf } });

      expect((await call("GET", "/session", as(pv), api)).json()).toMatchObject({
        role: "viewer",
        projectRoles: { shop: "reviewer" },
      });
      expect((await call("GET", "/session", as(dev), api)).json().projectRoles).toEqual({
        shop: "admin",
      });

      const id = await ticket();
      await toGate(id);
      // A reviewer in `shop` decides there; only the project's admin cancels.
      expect((await call("POST", `/tickets/${id}/cancel`, { ...as(pv) }, api)).json().error).toBe(
        "this takes the role admin; yours is reviewer",
      );
      expect(
        (
          await call(
            "POST",
            `/tickets/${id}/decision`,
            { body: approve("implement").body, ...as(pv) },
            api,
          )
        ).statusCode,
      ).toBe(200);
      expect((await call("POST", `/tickets/${id}/cancel`, as(dev), api)).statusCode).toBe(200);
      expect(
        (await call("POST", "/projects/shop/tasks/update/start", as(pv), api)).statusCode,
      ).toBe(403);
      // Not elsewhere, and not for what is not a project's.
      expect((await call("GET", "/users", as(dev), api)).statusCode).toBe(403);
      // A project whose roles do not name them, they do not even see.
      expect(
        (await call("POST", "/projects/other/evals", { body: {}, ...as(dev) }, api)).statusCode,
      ).toBe(404);
      // They never take away: a project that gives less leaves the account's own role.
      rules = { shop: { viewer: ["everyone"] } };
      expect((await call("GET", "/session", {}, api)).json().projectRoles).toEqual({});
      const other = await ticket();
      expect((await call("POST", `/tickets/${other}/cancel`, {}, api)).statusCode).toBe(200);
      // Without the rule, the viewer is a viewer again, at once.
      expect((await call("GET", "/session", as(pv), api)).json().projectRoles).toEqual({});
      await api.close();
    });

    it("decide who sees a project: its members and administrators, also in the figures", async () => {
      const added = await call("POST", "/users", {
        body: { email: "member@example.com", role: "viewer" },
      });
      const member = {
        headers: {
          cookie: (await login("member@example.com", added.json().password as string)).cookie,
        },
      };
      const other = await call("POST", "/users", {
        body: { email: "outsider@example.com", role: "reviewer" },
      });
      const outsider = {
        headers: {
          cookie: (await login("outsider@example.com", other.json().password as string)).cookie,
        },
      };
      const api = await createApi({
        ...options,
        projectRoles: () => ({ shop: { stakeholder: ["user:member@example.com"] } }),
      });
      const id = await ticket();
      await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, status, model, started_at, finished_at, cost_microusd)
         values ($1, $2, 'implement', 9, 'succeeded', 'm', now(), now(), 1000000)`,
        [ids.org, id],
      );
      const slugs = async (who: object) =>
        (await call("GET", "/projects", who, api))
          .json()
          .projects.map(({ slug }: { slug: string }) => slug);
      // The administrator sees every project, the member theirs, the outsider none.
      expect(await slugs({})).toContain("shop");
      expect(await slugs(member)).toEqual(["shop"]);
      expect(await slugs(outsider)).toEqual([]);
      // Not their tickets either, nor what they cost.
      const tickets = async (who: object) =>
        (await call("GET", "/tickets?status=open,running,waiting", who, api)).json().tickets.length;
      expect(await tickets(member)).toBeGreaterThan(0);
      expect(await tickets(outsider)).toBe(0);
      expect((await call("GET", `/tickets/${id}`, outsider, api)).statusCode).toBe(404);
      expect((await call("GET", `/tickets/${id}`, member, api)).statusCode).toBe(200);
      expect(
        (
          await call("POST", `/tickets/${id}/failure`, { body: { reason: "x" }, ...outsider }, api)
        ).json().error,
      ).toBe("no such ticket");
      expect((await call("GET", "/costs?period=all", outsider, api)).json().costs).toEqual([]);
      expect(
        (await call("GET", "/costs?period=all", member, api)).json().costs.length,
      ).toBeGreaterThan(0);
      expect((await call("GET", "/tasks", outsider, api)).json().tasks).toEqual([]);
      const delivery = (await call("GET", "/delivery", outsider, api)).json();
      expect(delivery.scopes.map(({ name }: { name: string }) => name)).toEqual(["your projects"]);
      // Metrics count every project: only for administrators and the organization's tokens.
      expect((await call("GET", "/metrics", member, api)).statusCode).toBe(403);
      await api.close();
    });

    it("get push messages about what waits for them, and put tickets aside", async () => {
      const added = await call("POST", "/users", {
        body: { email: "pusher@example.com", role: "reviewer" },
      });
      const person = {
        headers: {
          cookie: (await login("pusher@example.com", added.json().password as string)).cookie,
        },
      };
      const sent: string[] = [];
      const push = new WebPush({
        pool: db.pool,
        seed: randomBytes(32),
        publicUrl: "https://nightmill.example.com",
        logger: { info: () => {}, warn: () => {} },
        fetch: (async (url: string) => {
          sent.push(url);
          return new Response(null, { status: url.endsWith("gone") ? 410 : 201 });
        }) as unknown as typeof fetch,
      });
      const api = await createApi({ ...options, push });
      const browser = createECDH("prime256v1");
      browser.generateKeys();
      const subscription = (endpoint: string) => ({
        body: {
          endpoint,
          keys: {
            p256dh: browser.getPublicKey().toString("base64url"),
            auth: randomBytes(16).toString("base64url"),
          },
          label: "Phone · Safari",
        },
        ...person,
      });
      expect((await call("GET", "/push", person, api)).json().publicKey).toBe(push.publicKey);
      // Only the browsers' push services: nightmill sends nowhere else.
      const elsewhere = await call(
        "POST",
        "/push/subscriptions",
        subscription("https://10.0.0.1/hook"),
        api,
      );
      expect(elsewhere.statusCode).toBe(400);
      const phone = await call(
        "POST",
        "/push/subscriptions",
        subscription("https://web.push.apple.com/phone"),
        api,
      );
      expect(phone.statusCode).toBe(201);
      await call(
        "POST",
        "/push/subscriptions",
        subscription("https://web.push.apple.com/gone"),
        api,
      );
      expect((await call("POST", "/push/test", person, api)).json()).toEqual({
        sent: 1,
        failed: 1,
      });
      // The browser that is gone is no longer there.
      const listed = (await call("GET", "/push", person, api)).json().subscriptions;
      expect(listed.map(({ label }: { label: string }) => label)).toEqual(["Phone · Safari"]);

      // A ticket at a gate this reviewer decides: a message; one that is blocked, for administrators: none.
      const id = await ticket();
      await toGate(id);
      sent.length = 0;
      const waiting = {
        project: "shop",
        ticket: { id, externalId: "SHOP-9", title: "T", url: null },
        stage: "implement",
        text: "waits for a decision at `implement`",
        approvers: [],
        link: null,
      };
      await push.waiting({ ...waiting, for: "gate" });
      expect(sent).toEqual(["https://web.push.apple.com/phone"]);
      await push.waiting({ ...waiting, for: "blocked" });
      expect(sent).toHaveLength(1);
      // Nor for one in a project the person does not see.
      const hidden = await createApi({ ...options, push, projectRoles: () => ({}) });
      await push.waiting({ ...waiting, for: "gate" });
      expect(sent).toHaveLength(1);
      await hidden.close();
      // Someone else's browser is not theirs to remove.
      expect(
        (await call("DELETE", `/push/subscriptions/${phone.json().id}`, {}, api)).statusCode,
      ).toBe(404);
      expect(
        (await call("DELETE", `/push/subscriptions/${phone.json().id}`, person, api)).statusCode,
      ).toBe(204);

      // Put aside until a time; for this person only.
      const later = new Date(Date.now() + 3600_000).toISOString();
      expect(
        (await call("PUT", `/tickets/${id}/snooze`, { body: { until: later }, ...person }, api))
          .statusCode,
      ).toBe(204);
      const snoozes = (await call("GET", "/snoozes", person, api)).json().snoozes;
      expect(snoozes).toEqual([{ ticketId: id, since: expect.any(String), until: later }]);
      expect((await call("GET", "/snoozes", {}, api)).json().snoozes).toEqual([]);
      expect(
        (
          await call(
            "PUT",
            `/tickets/${id}/snooze`,
            { body: { until: new Date(Date.now() + 40 * 86_400_000).toISOString() }, ...person },
            api,
          )
        ).statusCode,
      ).toBe(400);
      await call("DELETE", `/tickets/${id}/snooze`, person, api);
      expect((await call("GET", "/snoozes", person, api)).json().snoozes).toEqual([]);
      await api.close();
    });

    it("are not for API tokens", async () => {
      const made = await call("POST", "/tokens", { body: { name: "ro", role: "viewer", days: 1 } });
      const api = await createApi({
        ...options,
        projectRoles: () => ({ shop: { admin: ["everyone"] } }),
      });
      const headers = { authorization: `Bearer ${made.json().token}`, cookie: "" };
      const id = await ticket();
      expect((await call("POST", `/tickets/${id}/cancel`, { headers }, api)).statusCode).toBe(403);
      expect((await call("GET", "/session", { headers }, api)).json().projectRoles).toEqual({});
      await api.close();
    });
  });

  describe("metrics", () => {
    it("tell Prometheus about tickets, runs, cost and requests, with a token", async () => {
      const id = await ticket();
      await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, status, model, input_tokens, output_tokens,
           cost_microusd, started_at, finished_at)
         values ($1, $2, 'implement', 1, 'succeeded', 'anthropic/claude-opus-5-5', 1000, 200, 1500000,
           now() - interval '90 seconds', now())`,
        [ids.org, id],
      );
      await call("GET", "/tickets");
      const made = await call("POST", "/tokens", {
        body: { name: "prometheus", role: "viewer", days: 30 },
      });
      const response = await call("GET", "/metrics", {
        headers: { authorization: `Bearer ${made.json().token}`, cookie: "" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/plain; version=0.0.4");
      const text = response.body;
      expect(text).toContain("# TYPE nightmill_tickets gauge");
      expect(text).toMatch(/nightmill_tickets\{project="shop",status="running"\} \d+/);
      expect(text).toContain(
        'nightmill_runs_total{project="shop",stage="implement",model="anthropic/claude-opus-5-5",status="succeeded"} 1',
      );
      expect(text).toContain(
        'nightmill_model_tokens_total{project="shop",model="anthropic/claude-opus-5-5",direction="input"} 1000',
      );
      expect(text).toContain(
        'nightmill_model_cost_usd_total{project="shop",model="anthropic/claude-opus-5-5"} 1.5',
      );
      expect(text).toMatch(
        /nightmill_run_duration_seconds_sum\{project="shop",stage="implement"\} 9\d/,
      );
      expect(text).toMatch(
        /nightmill_http_requests_total\{method="GET",route="\/api\/v1\/tickets",status="200"\} \d+/,
      );
      expect(text).toContain(
        'nightmill_http_request_duration_seconds_bucket{method="GET",route="/api/v1/tickets",le="+Inf"}',
      );
      // Only the caller's organizations.
      expect(text).not.toContain('project="secret"');
      expect((await call("GET", "/metrics", { headers: { cookie: "" } })).statusCode).toBe(401);
    });

    it("send a span for each request, in the trace the caller is in", async () => {
      const spans: SpanRecord[] = [];
      const api = await createApi({
        ...options,
        tracer: { record: (span: SpanRecord) => spans.push(span) } as unknown as Tracer,
      });
      const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
      await call(
        "GET",
        "/tickets",
        { headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01` } },
        api,
      );
      await call("GET", "/projects", {}, api);
      expect(spans[0]).toMatchObject({
        traceId: trace,
        parentSpanId: "00f067aa0ba902b7",
        name: "GET /api/v1/tickets",
        kind: 2,
        attributes: { "http.route": "/api/v1/tickets", "http.response.status_code": 200 },
      });
      expect(spans[1]?.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(spans[1]?.traceId).not.toBe(trace);
      await api.close();
    });
  });

  describe("readiness", () => {
    const parsed = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\ntasks:\n  readiness: { on: { readiness: true }, agent: developer }\nstages: { x: { gate: manual } }\n",
    );
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    const [readinessTask] = parsed.config.tasks;
    const finding = (key: string, ok: boolean) => ({
      key,
      title: `About ${key}`,
      ok,
      weight: 10,
      detail: ok ? "there" : "missing",
      advice: ok ? null : `Add ${key}.`,
    });
    const report = {
      score: 50,
      level: "partly",
      findings: [finding("tests", false), finding("ci", false), finding("readme", true)],
      commit: "c0ffee",
      checkedAt: "2026-12-28T00:00:00.000Z",
    };

    it("says how ready a repository is, and makes tickets of what is missing", async () => {
      const withTask = await createApi({
        ...options,
        readinessOf: async (slug) => (slug === "shop" ? (report as never) : undefined),
        tasks: async () => [{ projectId: ids.project, task: readinessTask as never }],
      });
      const read = await call("GET", "/projects/shop/readiness", {}, withTask);
      expect(read.statusCode).toBe(200);
      expect(read.json().readiness).toMatchObject({ score: 50, level: "partly" });
      expect((await call("GET", "/projects/nope/readiness", {}, withTask)).statusCode).toBe(404);

      const reviewer = await login(
        "ready@example.com",
        await accounts.add("ready@example.com", "R", "reviewer"),
      );
      const make = (body: object, headers?: Record<string, string>) =>
        call(
          "POST",
          "/projects/shop/readiness/tickets",
          { body, ...(headers && { headers }) },
          withTask,
        );
      expect((await make({}, { cookie: reviewer.cookie })).statusCode).toBe(403);
      expect((await make({ keys: ["Not valid"] })).statusCode).toBe(400);
      const made = await make({ keys: ["tests", "readme"] });
      expect(made.statusCode).toBe(200);
      expect(made.json().tickets).toEqual([
        { finding: "tests", ticket: "readiness-1", started: true },
      ]);
      // An open ticket per finding: only the other one is new.
      const again = (await make({})).json().tickets;
      expect(again).toMatchObject([
        { finding: "tests", started: false },
        { finding: "ci", ticket: "readiness-2", started: true },
      ]);
      const { rows } = await db.pool.query<{ title: string; about: string }>(
        `select title, cause->>'about' as about from tickets
         where project_id = $1 and task = 'readiness' order by external_id`,
        [ids.project],
      );
      expect(rows[0]?.title).toBe("readiness (About tests)");
      expect(rows[0]?.about).toMatch(
        /found: \*\*About tests\*\*: not yet \(missing\)\.\n\nAdd tests\./,
      );
      const audited = await db.pool.query(
        "select 1 from audit_events where action = 'project.readiness_tickets'",
      );
      expect(audited.rowCount).toBe(2);
      // Started by hand, it would have nothing to work on.
      expect(
        (await call("POST", "/projects/shop/tasks/readiness/start", {}, withTask)).statusCode,
      ).toBe(409);
      await accounts.remove("ready@example.com");
      await db.pool.query("update tickets set status = 'cancelled' where task = 'readiness'");

      const withoutTask = await createApi({ ...options, readinessOf: async () => report as never });
      const refused = await call(
        "POST",
        "/projects/shop/readiness/tickets",
        { body: {} },
        withoutTask,
      );
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/on: \{ readiness: true \}/);
      const failing = await createApi({
        ...options,
        readinessOf: async () => {
          throw new Error("git said https://token@example.com");
        },
      });
      const broken = await call("GET", "/projects/shop/readiness", {}, failing);
      expect(broken.statusCode).toBe(502);
      expect(broken.body).not.toContain("token");
    });
  });

  describe("follow-ups", () => {
    const parsedFollowUps = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\ntasks:\n  follow-up: { on: { followUps: true }, agent: developer }\nstages: { x: { gate: manual } }\n",
    );
    if (!parsedFollowUps.ok) throw new Error(JSON.stringify(parsedFollowUps.errors));
    const [followUpTask] = parsedFollowUps.config.tasks;

    it("lets the project's administrators start or dismiss what an agent proposed", async () => {
      const withTask = await createApi({
        ...options,
        tasks: async () => [{ projectId: ids.project, task: followUpTask as never }],
      });
      const origin = await ticket();
      const run = (
        await db.pool.query<{ id: string }>(
          "insert into runs (org_id, ticket_id, stage, attempt) values ($1, $2, 'x', 1) returning id",
          [ids.org, origin],
        )
      ).rows[0]?.id;
      const propose = async (title: string) =>
        (
          await db.pool.query<{ id: string }>(
            `insert into follow_ups (org_id, ticket_id, run_id, title, body)
             values ($1, $2, $3, $4, 'Because.') returning id`,
            [ids.org, origin, run, title],
          )
        ).rows[0]?.id;
      const first = await propose("Count cache misses");
      const second = await propose("Pin the base image");

      const listed = (await call("GET", `/tickets/${origin}/follow-ups`, {}, withTask)).json();
      expect(listed.followUps).toMatchObject([
        { id: first, title: "Count cache misses", status: "proposed", project: "shop" },
        { id: second, status: "proposed" },
      ]);
      const open = (await call("GET", "/follow-ups?project=shop", {}, withTask)).json().followUps;
      expect(open).toHaveLength(2);
      expect(open[0]).toMatchObject({ mayStart: true, ticketId: origin });

      // A reviewer sees them, but starting work is the administrators'.
      const reviewer = await login(
        "fu@example.com",
        await accounts.add("fu@example.com", "F", "reviewer"),
      );
      const seen = await call(
        "GET",
        "/follow-ups",
        { headers: { cookie: reviewer.cookie } },
        withTask,
      );
      expect(seen.json().followUps[0]).toMatchObject({ mayStart: false });
      const start = (id = first, headers?: Record<string, string>) =>
        call(
          "POST",
          `/tickets/${origin}/follow-ups/${id}/start`,
          headers ? { headers } : {},
          withTask,
        );
      expect((await start(first, { cookie: reviewer.cookie })).statusCode).toBe(403);
      await accounts.remove("fu@example.com");

      const started = await start();
      expect(started.statusCode).toBe(200);
      expect(started.json().ticket).toBe("follow-up-1");
      const { rows } = await db.pool.query<{ title: string; about: string }>(
        "select title, cause->>'about' as about from tickets where id = $1",
        [started.json().ticketId],
      );
      expect(rows[0]?.title).toBe("follow-up (Count cache misses)");
      expect(rows[0]?.about).toContain("# Count cache misses\n\nBecause.");
      expect(rows[0]?.about).toMatch(/while it worked on shop\/t-\d+/);
      // Once.
      expect((await start()).statusCode).toBe(409);
      // Of this ticket only.
      const other = await ticket();
      expect(
        (await call("POST", `/tickets/${other}/follow-ups/${second}/start`, {}, withTask))
          .statusCode,
      ).toBe(404);

      expect(
        (await call("POST", `/tickets/${origin}/follow-ups/${second}/dismiss`, {}, withTask))
          .statusCode,
      ).toBe(204);
      const after = (await call("GET", `/tickets/${origin}/follow-ups`, {}, withTask)).json();
      expect(after.followUps).toMatchObject([
        { status: "started", startedTicket: "follow-up-1", decidedBy: "Jo" },
        { status: "dismissed", decidedBy: "Jo" },
      ]);
      expect((await call("GET", "/follow-ups", {}, withTask)).json().followUps).toEqual([]);
      const audited = await db.pool.query(
        "select action from audit_events where action like 'follow_up.%' order by id",
      );
      expect(audited.rows.map(({ action }) => action)).toEqual([
        "follow_up.start",
        "follow_up.dismiss",
      ]);
      // Started by hand, it would have nothing to work on; without the task, nothing to start.
      expect(
        (await call("POST", "/projects/shop/tasks/follow-up/start", {}, withTask)).statusCode,
      ).toBe(409);
      const third = await propose("Third");
      const refused = await call("POST", `/tickets/${origin}/follow-ups/${third}/start`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/on: \{ followUps: true \}/);
      await db.pool.query("update tickets set status = 'cancelled' where task = 'follow-up'");
    });
  });

  describe("alerts", () => {
    const parsedAlerts = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\ntasks:\n  fix-errors: { on: { alert: true }, agent: developer, prompt: repo://fix.md }\nstages: { x: { gate: manual } }\n",
    );
    if (!parsedAlerts.ok) throw new Error(JSON.stringify(parsedAlerts.errors));
    const [fixErrors] = parsedAlerts.config.tasks;
    const alertApp = () =>
      createApi({
        ...options,
        tasks: async () => [{ projectId: ids.project, task: fixErrors as never }],
        sentrySecret: async () => new Secret("s3cret"),
      });
    const sentryBody = (eventId: string) =>
      JSON.stringify({
        action: "triggered",
        data: { event: { event_id: eventId, issue_id: "42", title: "TypeError" } },
      });

    it("start a ticket per problem from a token's delivery, and from Sentry's signed one", async () => {
      const api = await alertApp();
      const generic = await call(
        "POST",
        "/projects/shop/alerts",
        { body: { title: "Disk full", id: "1" } },
        api,
      );
      expect(generic.statusCode).toBe(202);
      expect(generic.json().tickets).toMatchObject([{ task: "fix-errors", started: true }]);
      // The same problem again, while its ticket is open: nothing new.
      const again = await call(
        "POST",
        "/projects/shop/alerts",
        { body: { title: "Disk full", id: "2" } },
        api,
      );
      expect(again.json().tickets).toMatchObject([{ started: false }]);
      expect(
        (await call("POST", "/projects/shop/alerts", { body: { nothing: 1 } }, api)).json(),
      ).toEqual({
        tickets: [],
      });

      const sentry = (body: string, signature: string, resource = "event_alert") =>
        api.inject({
          method: "POST",
          url: "/api/v1/hooks/sentry/shop",
          headers: {
            host: HOST,
            "content-type": "application/json",
            "sentry-hook-resource": resource,
            "sentry-hook-signature": signature,
          },
          payload: body,
        });
      const body = sentryBody("e1");
      const sign = (text: string, secret = "s3cret") =>
        createHmac("sha256", secret).update(text).digest("hex");
      expect((await sentry(body, sign(body, "wrong"))).statusCode).toBe(401);
      expect((await sentry(body, sign(body), "installation")).json()).toEqual({ tickets: [] });
      const started = await sentry(body, sign(body));
      expect(started.statusCode).toBe(202);
      expect(started.json().tickets).toMatchObject([{ started: true }]);
      const { rows } = await db.pool.query(
        "select title, cause->>'group' as \"group\" from tickets where task = 'fix-errors' order by created_at",
      );
      expect(rows.map(({ group }) => group)).toEqual([
        "alert:generic:Disk full",
        "alert:sentry:42",
      ]);
      await api.close();
    });

    it("are refused without a task for them, or without a role", async () => {
      expect(
        (await call("POST", "/projects/shop/alerts", { body: { title: "X" } })).statusCode,
      ).toBe(409);
      const api = await createApi({ ...options, sentrySecret: async () => undefined });
      const refused = await api.inject({
        method: "POST",
        url: "/api/v1/hooks/sentry/shop",
        headers: { host: HOST, "content-type": "application/json", "sentry-hook-signature": "00" },
        payload: "{}",
      });
      expect(refused.statusCode).toBe(401);
      await api.close();
    });
  });

  it("hands other systems' answers to external stages on as they came, without a session", async () => {
    const answers: { runId: string; timestamp?: string; signature?: string; body: string }[] = [];
    const api = await createApi({
      ...options,
      stageAnswer: async (runId, delivery) => {
        answers.push({ runId, ...delivery, body: delivery.body.toString("utf8") });
        return delivery.signature === "sha256=good"
          ? { ok: true }
          : { ok: false, status: 401, reason: "the answer is not signed for this run" };
      },
    });
    const answer = (signature: string) =>
      api.inject({
        method: "POST",
        url: "/api/v1/hooks/stages/run-1",
        headers: {
          host: HOST,
          "content-type": "application/json; charset=utf-8",
          "x-nightmill-timestamp": "1700000000",
          "x-nightmill-signature": signature,
        },
        payload: '{"outcome": "approved"}',
      });
    const taken = await answer("sha256=good");
    expect(taken.statusCode).toBe(202);
    expect(taken.json()).toEqual({ accepted: true });
    expect(answers[0]).toEqual({
      runId: "run-1",
      timestamp: "1700000000",
      signature: "sha256=good",
      body: '{"outcome": "approved"}',
    });
    const refused = await answer("sha256=bad");
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error).toBe("the answer is not signed for this run");
    await api.close();
    // Without a factory to take them, none.
    const none = await createApi(options);
    expect(
      (
        await none.inject({
          method: "POST",
          url: "/api/v1/hooks/stages/run-1",
          headers: { host: HOST },
          payload: "{}",
        })
      ).statusCode,
    ).toBe(404);
    await none.close();
  });

  describe("SCIM", () => {
    const scimApp = () =>
      createApi({
        ...options,
        scim: {
          directory: new ScimDirectory(db.pool, () => ({
            admin: ["group:nm-admins"],
            viewer: ["group:nm-users"],
          })),
          token: async () => new Secret("scim-secret-that-is-long-enough-to-count"),
        },
      });
    const scim = (
      api: FastifyInstance,
      method: string,
      url: string,
      body?: unknown,
      token = "scim-secret-that-is-long-enough-to-count",
    ) =>
      api.inject({
        method: method as "GET",
        url: `/scim/v2${url}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/scim+json" }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const patch = (...Operations: object[]) => ({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations,
    });
    const roleOf = async (email: string) =>
      (
        await db.pool.query(
          "select m.role from memberships m join users u on u.id = m.user_id where lower(u.email) = lower($1)",
          [email],
        )
      ).rows.map(({ role }) => role);
    const oidcLogin = (email: string) =>
      accounts.loginWith({
        issuer: "https://login.example.com",
        subject: `sub-${email}`,
        email,
        name: email,
        // The ID token says nothing about groups: SCIM does.
        roles: [],
      });

    it("keeps users and groups as the provider says, and gives roles through the groups", async () => {
      const api = await scimApp();
      expect((await scim(api, "GET", "/Users", undefined, "wrong")).statusCode).toBe(401);
      const refused = await scim(api, "GET", "/Users", undefined, "wrong");
      expect(refused.headers["content-type"]).toContain("application/scim+json");
      expect(refused.json()).toMatchObject({
        status: "401",
        schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      });

      const created = await scim(api, "POST", "/Users", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName: "ann@example.com",
        externalId: "e-ann",
        name: { givenName: "Ann", familyName: "Lee" },
        emails: [{ value: "Ann@example.com", type: "work", primary: true }],
        active: true,
      });
      expect(created.statusCode).toBe(201);
      const ann = created.json() as { id: string; displayName: string; meta: { location: string } };
      expect(ann.displayName).toBe("Ann Lee");
      expect(ann.meta.location).toBe(`http://localhost:7080/scim/v2/Users/${ann.id}`);
      expect(await roleOf("ann@example.com")).toEqual([]);
      expect(await oidcLogin("ann@example.com")).toEqual({ problem: "role" });
      // Twice is a conflict; a filter finds it.
      const again = await scim(api, "POST", "/Users", { userName: "ann@example.com" });
      expect(again.statusCode).toBe(409);
      expect(again.json().scimType).toBe("uniqueness");
      const found = await scim(
        api,
        "GET",
        `/Users?filter=${encodeURIComponent('userName eq "ANN@example.com"')}`,
      );
      expect(found.json()).toMatchObject({ totalResults: 1, Resources: [{ id: ann.id }] });
      expect(
        (await scim(api, "GET", `/Users?filter=${encodeURIComponent('title co "x"')}`)).json()
          .scimType,
      ).toBe("invalidFilter");

      const group = await scim(api, "POST", "/Groups", {
        displayName: "nm-users",
        members: [{ value: ann.id }],
      });
      expect(group.statusCode).toBe(201);
      const users = group.json() as { id: string };
      expect(await roleOf("ann@example.com")).toEqual(["viewer"]);
      const login1 = (await oidcLogin("ann@example.com")) as { token: string };
      const annCookie = `nightmill=${login1.token}`;
      expect(
        (await call("GET", "/session", { headers: { cookie: annCookie } }, api)).json().role,
      ).toBe("viewer");

      // Entra ID's way to deactivate: a string for the boolean.
      const off = await scim(
        api,
        "PATCH",
        `/Users/${ann.id}`,
        patch({ op: "Replace", path: "active", value: "False" }),
      );
      expect(off.json().active).toBe(false);
      expect(await roleOf("ann@example.com")).toEqual([]);
      expect(
        (await call("GET", "/session", { headers: { cookie: annCookie } }, api)).statusCode,
      ).toBe(401);
      expect(await oidcLogin("ann@example.com")).toEqual({ problem: "role" });
      await scim(
        api,
        "PATCH",
        `/Users/${ann.id}`,
        patch({ op: "replace", value: { active: true, "name.givenName": "Anne" } }),
      );
      expect(await roleOf("ann@example.com")).toEqual(["viewer"]);

      // Into the administrators, out of the users.
      const admins = (await scim(api, "POST", "/Groups", { displayName: "nm-admins" })).json() as {
        id: string;
      };
      await scim(
        api,
        "PATCH",
        `/Groups/${admins.id}`,
        patch({ op: "Add", path: "members", value: [{ value: ann.id }] }),
      );
      // Each group gives its role; together they reach what the strongest does.
      expect(await roleOf("ann@example.com")).toEqual(["admin", "viewer"]);
      await scim(
        api,
        "PATCH",
        `/Groups/${users.id}`,
        patch({ op: "Remove", path: `members[value eq "${ann.id}"]` }),
      );
      expect((await scim(api, "GET", `/Groups/${users.id}`)).json().members).toEqual([]);
      expect((await scim(api, "GET", `/Users/${ann.id}`)).json().groups).toEqual([
        expect.objectContaining({ value: admins.id, display: "nm-admins" }),
      ]);
      await scim(api, "DELETE", `/Groups/${admins.id}`);
      expect(await roleOf("ann@example.com")).toEqual([]);

      expect((await scim(api, "DELETE", `/Users/${ann.id}`)).statusCode).toBe(204);
      expect((await scim(api, "GET", `/Users/${ann.id}`)).statusCode).toBe(404);
      const audit = (await call("GET", "/audit")).json().events as {
        actor: string;
        action: string;
      }[];
      expect(
        audit.filter(({ action }) => action.startsWith("scim.")).map(({ action }) => action),
      ).toContain("scim.user_deleted");
      await api.close();
    });

    it("leaves accounts with a password to the command line", async () => {
      const api = await scimApp();
      const jo = await scim(api, "POST", "/Users", {
        userName: "jo@example.com",
        displayName: "Joe",
      });
      expect(jo.statusCode).toBe(201);
      expect(jo.json().displayName).toBe("Jo");
      // Its address stays: whoever has the token must not take over a password's account.
      const moved = await scim(api, "PUT", `/Users/${jo.json().id}`, {
        userName: "jo@example.com",
        emails: [{ value: "mallory@example.com", primary: true }],
      });
      expect(moved.json().emails).toEqual([expect.objectContaining({ value: "Jo@example.com" })]);
      await scim(
        api,
        "PATCH",
        `/Users/${jo.json().id}`,
        patch({ op: "replace", path: "active", value: false }),
      );
      expect(await roleOf("jo@example.com")).toEqual(["admin"]);
      await scim(api, "DELETE", `/Users/${jo.json().id}`);
      expect(await roleOf("jo@example.com")).toEqual(["admin"]);
      expect((await call("GET", "/session")).statusCode).toBe(200);
      await api.close();
    });

    it("is closed without a token", async () => {
      const api = await createApi({
        ...options,
        scim: {
          directory: new ScimDirectory(db.pool, () => undefined),
          token: async () => undefined,
        },
      });
      expect((await scim(api, "GET", "/Users")).json().detail).toContain("SCIM is not set up");
      await api.close();
      const short = await createApi({
        ...options,
        scim: {
          directory: new ScimDirectory(db.pool, () => undefined),
          token: async () => new Secret("short"),
        },
      });
      expect((await scim(short, "GET", "/Users", undefined, "short")).json().detail).toContain(
        "32 characters",
      );
      await short.close();
    });
  });

  describe("backups", () => {
    it("lists them for administrators, and says where nightmill makes none", async () => {
      const backup = {
        name: "nightmill-20260102T030000Z.dump",
        kind: "backup",
        at: "2026-01-02T03:00:00.000Z",
        bytes: 9,
      } as const;
      const api = await createApi({ ...options, backups: async () => [backup] });
      expect((await call("GET", "/setup/backups", {}, api)).json()).toEqual({
        tracked: true,
        backups: [backup],
        copiesChangeable: false,
      });
      await api.close();

      expect((await call("GET", "/setup/backups")).json()).toEqual({
        tracked: false,
        backups: [],
        copiesChangeable: false,
      });
      const secret = await accounts.add("viewer@example.com");
      await accounts.setRole("viewer@example.com", "viewer");
      const viewer = (await login("viewer@example.com", secret)).cookie;
      expect(
        (await call("GET", "/setup/backups", { headers: { cookie: viewer } })).statusCode,
      ).toBe(403);
      await accounts.remove("viewer@example.com");
    });
  });

  describe("the guided setup", () => {
    it("keeps the answers for administrators, and whether it was finished", async () => {
      expect((await call("GET", "/onboarding")).json()).toEqual({
        answers: { skipped: [] },
        finishedAt: null,
      });
      const answers = { scale: "team", autonomy: "low", skipped: ["backups"], step: "project" };
      expect((await call("PUT", "/onboarding", { body: { answers } })).json()).toEqual({
        answers,
        finishedAt: null,
      });
      const finished = (
        await call("PUT", "/onboarding", { body: { answers, finished: true } })
      ).json();
      expect(finished.finishedAt).toEqual(expect.any(String));
      // Later answers keep when it was finished; `false` opens it again.
      const later = await call("PUT", "/onboarding", {
        body: { answers: { ...answers, step: "ready" } },
      });
      expect(later.json().finishedAt).toBe(finished.finishedAt);
      const reopened = await call("PUT", "/onboarding", { body: { answers, finished: false } });
      expect(reopened.json().finishedAt).toBeNull();

      expect(
        (await call("PUT", "/onboarding", { body: { answers: { scale: "galaxy" } } })).statusCode,
      ).toBe(400);
      expect(
        (await call("PUT", "/onboarding", { body: { answers: { password: "x" } } })).statusCode,
      ).toBe(400);
      const secret = await accounts.add("viewer@example.com");
      await accounts.setRole("viewer@example.com", "viewer");
      const viewer = (await login("viewer@example.com", secret)).cookie;
      expect((await call("GET", "/onboarding", { headers: { cookie: viewer } })).statusCode).toBe(
        403,
      );
      await accounts.remove("viewer@example.com");
    });
  });

  describe("updates", () => {
    it("tells administrators of a newer release, and how they update", async () => {
      const status = {
        enabled: true,
        current: "0.3.0",
        latest: {
          version: "0.4.0",
          url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.4.0",
          publishedAt: null,
        },
        available: true,
        checkedAt: "2026-12-19T12:00:00.000Z",
        error: null,
      };
      const api = await createApi({ ...options, updates: { status: () => status } });
      expect((await call("GET", "/setup/updates", {}, api)).json()).toEqual({
        ...status,
        kubernetes: false,
      });
      await api.close();

      expect((await call("GET", "/setup/updates")).json()).toMatchObject({
        enabled: false,
        available: false,
      });
      const secret = await accounts.add("viewer@example.com");
      await accounts.setRole("viewer@example.com", "viewer");
      const viewer = (await login("viewer@example.com", secret)).cookie;
      expect(
        (await call("GET", "/setup/updates", { headers: { cookie: viewer } })).statusCode,
      ).toBe(403);
      await accounts.remove("viewer@example.com");
    });
  });

  describe("copies of the backups", () => {
    let api: FastifyInstance;
    let secretStore: SecretStore;
    let settingsStore: SettingsStore;
    const checked: unknown[] = [];
    let files = new Map<string, string>();
    const status = { where: "s3://acme-backups/nightmill/", keep: 30, copies: [] };
    let runs = 0;

    const start = async (file: Record<string, unknown> = {}) => {
      await api?.close();
      await db.pool.query("delete from settings_versions");
      await db.pool.query("delete from secrets");
      secretStore = new SecretStore({ pool: db.pool, key: randomBytes(32) });
      settingsStore = new SettingsStore({
        pool: db.pool,
        file: asCode(file),
        source: "nightmill.yaml",
      });
      api = await createApi({
        ...options,
        settings: settingsStore,
        backups: async () => [],
        secrets: {
          store: secretStore,
          isFile: async (name) => files.has(name),
          read: async (name) => {
            const text = files.get(name);
            return text === undefined ? secretStore.get(name) : new Secret(text);
          },
        },
        copies: {
          status: () => status,
          run: async () => {
            runs++;
            return status;
          },
        },
        checkCopies: async (copies, given) => {
          checked.push(
            copies.s3
              ? { ...copies.s3, accessKeyId: given.access_key_id?.reveal() }
              : { ...copies, secrets: Object.keys(given) },
          );
          if (Object.values(given).some((secret) => secret.reveal() === "wrong")) {
            throw new S3Error("s3.example.com answered 403 SignatureDoesNotMatch", 403);
          }
        },
      });
    };

    afterEach(() => {
      files = new Map();
      checked.length = 0;
    });

    afterAll(async () => {
      await api?.close();
      await db.pool.query("delete from secrets");
      await db.pool.query("delete from settings_versions");
    });

    const s3 = { endpoint: "https://s3.example.com", bucket: "acme-backups" };
    const put = (body: object) => call("PUT", "/setup/backups/copies", { body }, api);

    it("checks the storage, keeps the key encrypted and stores the settings", async () => {
      await start();
      const view = (await call("GET", "/setup/backups", {}, api)).json();
      expect(view).toMatchObject({ copies: status, copiesChangeable: true });
      expect(view.copiesSettings).toBeUndefined();
      const answer = await put({ s3, keep: 10, accessKeyId: "AKIA1", secretAccessKey: " k3y " });
      expect(answer.statusCode).toBe(200);
      expect(checked).toEqual([
        {
          ...s3,
          region: "us-east-1",
          prefix: "nightmill/",
          pathStyle: false,
          accessKeyId: "AKIA1",
        },
      ]);
      expect((await secretStore.get("s3_secret_access_key"))?.reveal()).toBe("k3y");
      expect(await settingsStore.latest()).toMatchObject({
        document: { backups: { copies: { s3, keep: 10 } } },
        comment: "copies of the backups to s3://acme-backups/nightmill/",
      });
      // Another folder, with the stored key.
      expect((await put({ s3: { ...s3, prefix: "mill/" } })).statusCode).toBe(200);
      expect(checked[1]).toMatchObject({ prefix: "mill/", accessKeyId: "AKIA1" });
      expect((await call("GET", "/setup/backups", {}, api)).json().copiesSettings).toEqual({
        s3: { ...s3, region: "us-east-1", prefix: "mill/", pathStyle: false },
        keep: 30,
      });
      const settingsView = (await call("GET", "/settings", {}, api)).json();
      expect(JSON.stringify(settingsView)).not.toContain("k3y");

      expect((await call("POST", "/setup/backups/copies/run", {}, api)).json()).toEqual(status);
      expect(runs).toBe(1);

      expect((await call("DELETE", "/setup/backups/copies", {}, api)).statusCode).toBe(200);
      expect(await secretStore.list()).toEqual([]);
      expect(await settingsStore.latest()).toMatchObject({
        document: {},
        comment: "no more copies of the backups",
      });
    });

    it("says what is wrong before it stores anything", async () => {
      await start();
      const missing = await put({ s3 });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error).toBe("enter the access key ID and the secret access key");
      expect((await put({ s3, accessKeyId: "AK IA", secretAccessKey: "k" })).statusCode).toBe(400);
      expect((await put({ s3, accessKeyId: "AKIA1" })).json().error).toBe(
        "enter both the access key ID and the secret access key",
      );
      const wrong = await put({ s3, accessKeyId: "AKIA1", secretAccessKey: "wrong" });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error).toBe(
        "copies cannot be written there: s3.example.com answered 403 SignatureDoesNotMatch",
      );
      const plain = await put({
        s3: { ...s3, endpoint: "http://s3.example.com" },
        accessKeyId: "AKIA1",
        secretAccessKey: "k",
      });
      expect(plain.statusCode).toBe(400);
      expect(
        (await put({ s3: { ...s3, bucket: "No_Bucket" }, accessKeyId: "a", secretAccessKey: "k" }))
          .statusCode,
      ).toBe(400);
      expect(await secretStore.list()).toEqual([]);
      expect(await settingsStore.latest()).toBeUndefined();
    });

    it("copies to Azure Blob Storage or WebDAV instead, with their own secrets", async () => {
      await start();
      expect((await put({ s3, accessKeyId: "AKIA1", secretAccessKey: "k3y" })).statusCode).toBe(
        200,
      );
      const azure = { account: "acmebackups", container: "nightmill" };
      expect((await put({ azure })).json().error).toBe("enter the SAS token");
      expect((await put({ azure, sasToken: "?sv=2024&sig=abc" })).statusCode).toBe(200);
      expect(checked.at(-1)).toEqual({
        azure: { ...azure, prefix: "nightmill/" },
        keep: 30,
        secrets: ["sas_token"],
      });
      // Stored without the `?`; the S3 key is gone.
      expect((await secretStore.get("azure_sas_token"))?.reveal()).toBe("sv=2024&sig=abc");
      expect(await secretStore.list()).toEqual([
        expect.objectContaining({ name: "azure_sas_token" }),
      ]);
      expect((await settingsStore.latest())?.comment).toBe(
        "copies of the backups to https://acmebackups.blob.core.windows.net/nightmill/nightmill/",
      );
      // The stored token, for another folder.
      expect((await put({ azure: { ...azure, prefix: "mill/" } })).statusCode).toBe(200);

      const webdav = {
        url: "https://cloud.example.com/remote.php/dav/files/mill/backups/",
        user: "mill",
      };
      expect((await put({ webdav, password: "pa:ss word" })).statusCode).toBe(200);
      expect((await secretStore.get("webdav_password"))?.reveal()).toBe("pa:ss word");
      expect((await call("GET", "/setup/backups", {}, api)).json().copiesSettings).toEqual({
        webdav,
        keep: 30,
      });
      // One kind at a time, over https, with names they accept.
      expect((await put({ s3, webdav, password: "p" })).json().error).toBe(
        "set one of s3, azure or webdav",
      );
      expect(
        (await put({ webdav: { ...webdav, url: "http://cloud.example.com/" } })).statusCode,
      ).toBe(400);
      expect((await put({ azure: { container: "nightmill" }, sasToken: "s" })).statusCode).toBe(
        400,
      );
      expect(
        (await put({ azure: { ...azure, container: "No_Container" }, sasToken: "s" })).statusCode,
      ).toBe(400);
      expect(JSON.stringify((await call("GET", "/settings", {}, api)).json())).not.toContain(
        "pa:ss",
      );
    });

    it("keeps test recordings on this server or in storage elsewhere, as long as set", async () => {
      await start();
      const recordings = (body: object) => call("PUT", "/setup/recordings", { body }, api);
      expect((await call("GET", "/setup/recordings", {}, api)).json()).toMatchObject({
        settings: { keepDays: 7 },
        changeable: true,
      });
      // Elsewhere: checked, with secrets of their own, apart from those of the backups.
      expect(
        (await put({ s3, accessKeyId: "AKIA1", secretAccessKey: "backup key" })).statusCode,
      ).toBe(200);
      expect((await recordings({ keepDays: 14, s3 })).json().error).toBe(
        "enter the access key ID and the secret access key",
      );
      const wrong = await recordings({
        keepDays: 14,
        s3,
        accessKeyId: "A",
        secretAccessKey: "wrong",
      });
      expect(wrong.json().error).toBe(
        "recordings cannot be written there: s3.example.com answered 403 SignatureDoesNotMatch",
      );
      const answer = await recordings({
        keepDays: 14,
        s3: { ...s3, prefix: "recordings/" },
        accessKeyId: "AKIA2",
        secretAccessKey: "video key",
      });
      expect(answer.statusCode).toBe(200);
      expect(checked.at(-1)).toMatchObject({ prefix: "recordings/", accessKeyId: "AKIA2" });
      expect((await secretStore.get("recordings_s3_secret_access_key"))?.reveal()).toBe(
        "video key",
      );
      expect((await secretStore.get("s3_secret_access_key"))?.reveal()).toBe("backup key");
      expect(await settingsStore.latest()).toMatchObject({
        document: {
          backups: { copies: { s3 } },
          recordings: { keepDays: 14, s3: { ...s3, prefix: "recordings/" } },
        },
        comment: "recordings in s3://acme-backups/recordings/, for 14 days",
      });
      // Back on this server: their secrets go, the backups' stay.
      expect((await recordings({ keepDays: 0 })).statusCode).toBe(200);
      expect(await secretStore.get("recordings_s3_secret_access_key")).toBeUndefined();
      expect((await secretStore.get("s3_secret_access_key"))?.reveal()).toBe("backup key");
      expect((await settingsStore.latest())?.document.recordings).toEqual({ keepDays: 0 });
      expect((await recordings({ keepDays: -1 })).statusCode).toBe(400);
      expect(
        (await recordings({ keepDays: 7, s3, webdav: { url: "https://x.example/", user: "u" } }))
          .statusCode,
      ).toBe(400);
      const as = await login(
        "rec@example.com",
        await accounts.add("rec@example.com", "Rec", "reviewer"),
      );
      expect(
        (
          await call(
            "PUT",
            "/setup/recordings",
            { body: { keepDays: 1 }, headers: { cookie: as.cookie } },
            api,
          )
        ).statusCode,
      ).toBe(403);
    });

    it("leaves copies that nightmill.yaml sets, and key files, alone", async () => {
      await start({ backups: { copies: { s3 } } });
      expect((await call("GET", "/setup/backups", {}, api)).json().copiesChangeable).toBe(false);
      expect((await put({ s3, accessKeyId: "a", secretAccessKey: "k" })).statusCode).toBe(409);
      expect((await call("DELETE", "/setup/backups/copies", {}, api)).statusCode).toBe(409);
      await start();
      files = new Map([
        ["s3_access_key_id", "AKIAFILE"],
        ["s3_secret_access_key", "k"],
      ]);
      expect((await put({ s3, accessKeyId: "a", secretAccessKey: "k" })).statusCode).toBe(409);
      // The files are the key.
      expect((await put({ s3 })).statusCode).toBe(200);
      expect(checked.at(-1)).toMatchObject({ accessKeyId: "AKIAFILE" });
    });

    it("is only for admins", async () => {
      await start();
      const as = await login("q@example.com", await accounts.add("q@example.com", "Q", "reviewer"));
      for (const [method, path] of [
        ["PUT", "/setup/backups/copies"],
        ["DELETE", "/setup/backups/copies"],
        ["POST", "/setup/backups/copies/run"],
      ] as const) {
        const answer = await call(
          method,
          path,
          { body: { s3 }, headers: { cookie: as.cookie } },
          api,
        );
        expect(answer.statusCode).toBe(403);
      }
      await accounts.remove("q@example.com");
    });
  });

  describe("policies", () => {
    let api: FastifyInstance;
    let settingsStore: SettingsStore;

    const start = async (file: Record<string, unknown> = {}) => {
      await api?.close();
      await db.pool.query("delete from settings_versions");
      settingsStore = new SettingsStore({
        pool: db.pool,
        file: asCode(file),
        source: "nightmill.yaml",
      });
      api = await createApi({ ...options, settings: settingsStore });
    };

    afterAll(async () => {
      await api?.close();
      await db.pool.query("delete from settings_versions");
    });

    const put = (name: string, body: object) =>
      call("PUT", `/policies/principles/${name}`, { body }, api);

    it("keeps principles as settings, with their history", async () => {
      await start();
      expect((await call("GET", "/policies", {}, api)).json()).toEqual({
        principles: [],
        skills: [],
        mcp: [],
        registries: [],
        stages: [],
        flows: [],
        flowPolicy: null,
        minimum: {
          gate: "auto",
          autoApprove: "medium",
          autoMerge: true,
          stages: [],
          library: [],
          suites: {},
          fixedAgents: false,
        },
        models: { aliases: {}, allowed: [], fallbacks: {} },
        runs: {},
        costs: {},
        autonomy: {},
        budget: null,
        groups: [],
        maintains: [],
        projects: [],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        limited: [],
        exceptions: [],
        packs: [],
        checkRegistries: [],
        builtinStages: expect.arrayContaining([
          expect.objectContaining({ name: "security-review", title: "Security review" }),
        ]),
        builtinFlows: expect.arrayContaining([
          expect.objectContaining({ name: "quick", version: 1 }),
        ]),
        changeable: true,
      });
      expect(
        (await put("security", { text: " Never log secrets. ", required: true })).statusCode,
      ).toBe(200);
      expect((await put("style", { text: "Short functions.", required: false })).statusCode).toBe(
        200,
      );
      expect(
        (await put("style", { text: "Short, named functions.", required: false })).statusCode,
      ).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().principles).toEqual([
        { name: "security", text: "Never log secrets.", required: true },
        { name: "style", text: "Short, named functions.", required: false },
      ]);
      expect((await call("DELETE", "/policies/principles/style", {}, api)).statusCode).toBe(200);
      expect((await call("DELETE", "/policies/principles/style", {}, api)).statusCode).toBe(404);
      const history = (await settingsStore.history()).map((version) => version.comment);
      expect(history).toEqual([
        "principle style removed",
        "principle style changed",
        "principle style added",
        "principle security added",
      ]);
    });

    it("refuses what is not a principle, and a policy that nightmill.yaml sets", async () => {
      await start();
      expect((await put("Security", { text: "x", required: false })).statusCode).toBe(400);
      expect((await put("security", { text: "  ", required: false })).statusCode).toBe(400);
      await start({ policies: { principles: { security: { text: "x" } } } });
      expect((await call("GET", "/policies", {}, api)).json()).toEqual({
        principles: [{ name: "security", text: "x", required: false }],
        skills: [],
        mcp: [],
        registries: [],
        stages: [],
        flows: [],
        flowPolicy: null,
        minimum: {
          gate: "auto",
          autoApprove: "medium",
          autoMerge: true,
          stages: [],
          library: [],
          suites: {},
          fixedAgents: false,
        },
        models: { aliases: {}, allowed: [], fallbacks: {} },
        runs: {},
        costs: {},
        autonomy: {},
        budget: null,
        groups: [],
        maintains: [],
        projects: [],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        limited: [],
        exceptions: [],
        packs: [],
        checkRegistries: [],
        builtinStages: expect.any(Array),
        builtinFlows: expect.any(Array),
        changeable: false,
      });
      expect((await put("style", { text: "x", required: false })).statusCode).toBe(409);
    });

    it("keeps project groups, with their own part of the policies", async () => {
      await start({
        scm: { github: {} },
        projects: [
          { slug: "shop", repository: "github.com/acme/shop" },
          { slug: "blog", repository: "github.com/acme/blog" },
        ],
      });
      const group = (body: object) => call("PUT", "/policies/groups/regulated", { body }, api);
      expect(
        (await call("PUT", "/policies/groups/regulated/mcp", { body: { servers: [] } }, api))
          .statusCode,
      ).toBe(404);
      expect((await group({ description: "Payments", projects: ["shop"] })).statusCode).toBe(200);
      expect((await group({ projects: ["ghost"] })).statusCode).toBe(400);
      const pci = { text: "Card numbers stay in the payment service.", required: true };
      expect(
        (await call("PUT", "/policies/groups/regulated/principles/pci", { body: pci }, api))
          .statusCode,
      ).toBe(200);
      const minimum = { gate: "review", autoApprove: "none", autoMerge: false };
      expect(
        (await call("PUT", "/policies/groups/regulated/minimum", { body: minimum }, api))
          .statusCode,
      ).toBe(200);
      // Names are unique in all the policies.
      expect((await put("pci", { text: "x", required: false })).statusCode).toBe(400);

      const view = (await call("GET", "/policies", {}, api)).json();
      expect(view.projects).toEqual(["blog", "shop"]);
      expect(view.principles).toEqual([]);
      expect(view.groups).toEqual([
        {
          name: "regulated",
          description: "Payments",
          projects: ["shop"],
          maintainers: [],
          principles: [{ name: "pci", ...pci }],
          skills: [],
          mcp: [],
          registries: [],
          stages: [],
          flows: [],
          flowPolicy: null,
          minimum: { ...minimum, stages: [], library: [], suites: {}, fixedAgents: false },
          models: { aliases: {}, allowed: [], fallbacks: {} },
          runs: {},
          costs: {},
          autonomy: {},
          budget: null,
        },
      ]);
      expect((await call("DELETE", "/policies/groups/regulated", {}, api)).statusCode).toBe(200);
      expect((await call("DELETE", "/policies/groups/regulated", {}, api)).statusCode).toBe(404);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "project group regulated removed",
        "project group regulated: minimum gates: auto gates count as review, approve up to none risk by itself, no merging by itself",
        "project group regulated: principle pci added",
        "project group regulated added: projects shop",
      ]);
    });

    it("keeps the minimum gates", async () => {
      await start();
      const minimum = { gate: "review", autoApprove: "low", autoMerge: false };
      const stages = ["security-review", "docs-review"];
      expect(
        (await call("PUT", "/policies/minimum", { body: { ...minimum, stages } }, api)).statusCode,
      ).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().minimum).toEqual({
        ...minimum,
        stages,
        library: [],
        suites: {},
        fixedAgents: false,
      });
      expect((await settingsStore.history())[0]?.comment).toBe(
        "minimum gates: auto gates count as review, approve up to low risk by itself, no merging by itself, required stages security-review, docs-review",
      );
      // Required checks and the network profiles projects may use; left out, they stay.
      const suites = { secrets: { command: "gitleaks detect", network: [] } };
      const checked = { ...minimum, suites, networks: ["npm"] };
      expect((await call("PUT", "/policies/minimum", { body: checked }, api)).statusCode).toBe(200);
      expect((await settingsStore.history())[0]?.comment).toBe(
        "minimum gates: auto gates count as review, approve up to low risk by itself, no merging by itself, required checks secrets, only the network profiles npm",
      );
      expect((await call("PUT", "/policies/minimum", { body: minimum }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().minimum).toMatchObject({
        suites,
        networks: ["npm"],
      });
      const any = { ...minimum, suites: {}, networks: null };
      expect((await call("PUT", "/policies/minimum", { body: any }, api)).statusCode).toBe(200);
      const after = (await call("GET", "/policies", {}, api)).json().minimum;
      expect(after.suites).toEqual({});
      expect(after.networks).toBeUndefined();
      // Without `stages`, they stay as they are.
      expect((await call("PUT", "/policies/minimum", { body: minimum }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().minimum.stages).toEqual(stages);
      const loose = { ...minimum, autoApprove: "high" };
      expect((await call("PUT", "/policies/minimum", { body: loose }, api)).statusCode).toBe(400);
      const unknown = { ...minimum, stages: ["ghost-review"] };
      expect((await call("PUT", "/policies/minimum", { body: unknown }, api)).statusCode).toBe(400);
      // Stages choose only their agent; left out, it stays.
      const fixed = { ...minimum, fixedAgents: true };
      expect((await call("PUT", "/policies/minimum", { body: fixed }, api)).statusCode).toBe(200);
      expect((await settingsStore.history())[0]?.comment).toBe(
        "minimum gates: auto gates count as review, approve up to low risk by itself, no merging by itself, stages choose only their agent",
      );
      expect((await call("PUT", "/policies/minimum", { body: minimum }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().minimum.fixedAgents).toBe(true);
      const loosened = { ...minimum, fixedAgents: false };
      expect((await call("PUT", "/policies/minimum", { body: loosened }, api)).statusCode).toBe(
        200,
      );
      expect((await call("GET", "/policies", {}, api)).json().minimum.fixedAgents).toBe(false);
    });

    it("previews what a change of the policies would do, without storing it", async () => {
      await start({
        scm: { github: {} },
        projects: [
          { slug: "shop", repository: "github.com/acme/shop" },
          { slug: "blog", repository: "github.com/acme/blog" },
        ],
      });
      const asked: (string | undefined)[] = [];
      const preview = await createApi({
        ...options,
        settings: settingsStore,
        compliance: async (config) => {
          asked.push(config?.policies.minimum.gate);
          const strict = config?.policies.minimum.gate === "review";
          return [
            {
              orgId: ids.org,
              slug: "shop",
              groups: [],
              problem: strict ? "factory.yaml: the deploy has no approvers" : null,
              notes: [],
              exceptions: [],
            },
            { orgId: ids.org, slug: "blog", groups: [], problem: null, notes: [], exceptions: [] },
            {
              orgId: randomUUID(),
              slug: "other",
              groups: [],
              problem: "x",
              notes: [],
              exceptions: [],
            },
          ];
        },
      });
      try {
        const minimum = { gate: "review", autoApprove: "none", autoMerge: false };
        const answer = await call(
          "PUT",
          "/policies/minimum?preview=true",
          { body: minimum },
          preview,
        );
        expect(answer.json()).toEqual({
          preview: [
            {
              project: "shop",
              before: { problem: null, notes: [] },
              after: { problem: "factory.yaml: the deploy has no approvers", notes: [] },
            },
          ],
        });
        expect(asked).toEqual([undefined, "review"]);
        // Nothing was stored.
        expect(await settingsStore.history()).toEqual([]);
        const bad = { ...minimum, stages: ["ghost-review"] };
        expect(
          (await call("PUT", "/policies/minimum?preview=true", { body: bad }, preview)).statusCode,
        ).toBe(400);
      } finally {
        await preview.close();
      }
    });

    it("lets administrators let a project off a rule until a day, and end it", async () => {
      await start({
        scm: { github: {} },
        projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
      });
      const day = (days: number) =>
        new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
      const exception = {
        project: "shop",
        rule: "stage:security-review",
        reason: "the scanner does not know Elixir yet",
        owner: "ops@example.com",
        expires: day(30),
      };
      const put = (body: object) => call("PUT", "/policies/exceptions", { body }, api);
      expect((await put(exception)).statusCode).toBe(200);
      expect((await put({ ...exception, expires: day(60) })).statusCode).toBe(200);
      expect((await put({ ...exception, expires: day(-2) })).json().error).toBe(
        "expires: is over already",
      );
      expect((await put({ ...exception, expires: day(400) })).json().error).toBe(
        "expires: at most a year from now",
      );
      expect((await put({ ...exception, rule: "everything" })).statusCode).toBe(400);
      expect((await put({ ...exception, project: "ghost" })).statusCode).toBe(400);
      expect((await call("GET", "/policies", {}, api)).json().exceptions).toEqual([
        { ...exception, expires: day(60), active: true },
      ]);
      const end = "/policies/exceptions?project=shop&rule=stage%3Asecurity-review";
      expect((await call("DELETE", end, {}, api)).statusCode).toBe(200);
      expect((await call("DELETE", end, {}, api)).statusCode).toBe(404);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "exception stage:security-review for shop removed",
        `exception stage:security-review for shop until ${day(60)} changed (ops@example.com): the scanner does not know Elixir yet`,
        `exception stage:security-review for shop until ${day(30)} added (ops@example.com): the scanner does not know Elixir yet`,
      ]);
    });

    it("keeps the models of all projects, of a group and of one project", async () => {
      await start({
        scm: { github: {} },
        projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
      });
      const company = { aliases: { default: "openai/gpt-a" }, allowed: ["openai/*"] };
      expect((await call("PUT", "/policies/models", { body: company }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().models).toEqual({
        ...company,
        fallbacks: {},
      });
      // Fallbacks: a change that leaves them out keeps them.
      const fallbacks = { "openai/gpt-a": ["azure/gpt-a"] };
      expect(
        (await call("PUT", "/policies/models", { body: { ...company, fallbacks } }, api))
          .statusCode,
      ).toBe(200);
      expect((await call("PUT", "/policies/models", { body: company }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().models.fallbacks).toEqual(fallbacks);
      expect((await settingsStore.history())[0]?.comment).toBe(
        "models: default openai/gpt-a; allowed openai/*; fallbacks openai/gpt-a then azure/gpt-a",
      );
      const loose = { ...company, fallbacks: { "openai/gpt-a": ["gpt-b"] } };
      expect((await call("PUT", "/policies/models", { body: loose }, api)).statusCode).toBe(400);
      const bad = { aliases: { default: "gpt-a" }, allowed: [] };
      expect((await call("PUT", "/policies/models", { body: bad }, api)).statusCode).toBe(400);
      expect(
        (await call("PUT", "/policies/models", { body: { allowed: ["openai/gpt-*-mini"] } }, api))
          .statusCode,
      ).toBe(400);

      // nightmill.yaml sets the projects here: they cannot be changed.
      const own = { aliases: { default: "ollama/qwen3" }, allowed: ["ollama/*"] };
      expect((await call("PUT", "/projects/shop/models", { body: own }, api)).statusCode).toBe(409);
      await start({ scm: { github: {} } });
      const latest = await settingsStore.latest();
      await settingsStore.write({
        base: latest?.version ?? 0,
        document: { projects: [{ slug: "shop", repository: "github.com/acme/shop" }] },
        author: { name: "t" },
        comment: "project shop added",
      });
      expect((await call("PUT", "/projects/shop/models", { body: own }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().projectModels).toEqual({
        shop: { ...own, fallbacks: {} },
      });
      expect((await call("PUT", "/projects/ghost/models", { body: own }, api)).statusCode).toBe(
        404,
      );
      expect((await call("PUT", "/projects/shop/models", { body: {} }, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().projectModels).toEqual({});
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 2)).toEqual(
        [
          "project shop: models as the policies'",
          "project shop: models default ollama/qwen3; allowed ollama/*",
        ],
      );
    });

    it("keeps budgets of all projects and of a group", async () => {
      await start({ scm: { github: {} } });
      const latest = await settingsStore.latest();
      await settingsStore.write({
        base: latest?.version ?? 0,
        document: {
          projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
          policies: { groups: { web: { projects: ["shop"] } } },
        },
        author: { name: "t" },
        comment: "project shop added",
      });
      const put = (path: string, body: unknown) => call("PUT", path, { body }, api);
      expect((await put("/policies/budget", { monthUsd: 500 })).statusCode).toBe(200);
      expect(
        (await put("/policies/groups/web/budget", { dayUsd: 10, alerts: [100, 50, 50] }))
          .statusCode,
      ).toBe(200);
      const view = (await call("GET", "/policies", {}, api)).json();
      expect(view.budget).toEqual({ monthUsd: 500, alerts: [80, 100] });
      expect(view.groups[0].budget).toEqual({ dayUsd: 10, alerts: [50, 100] });
      expect((await put("/policies/budget", { monthUsd: -1 })).statusCode).toBe(400);
      expect((await put("/policies/budget", { monthUsd: 5, alerts: [0] })).statusCode).toBe(400);
      expect((await put("/policies/budget", { monthUsd: null })).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().budget).toBeNull();
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 3)).toEqual(
        [
          "budget: none",
          "project group web: budget: $10 a day, alerts at 50%, 100%",
          "budget: $500 a month, alerts at 80%, 100%",
        ],
      );
    });

    it("keeps cost limits per ticket and alerts for unusual costs, at each level", async () => {
      await start({ scm: { github: {} } });
      const latest = await settingsStore.latest();
      await settingsStore.write({
        base: latest?.version ?? 0,
        document: {
          projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
          policies: { groups: { web: { projects: ["shop"] } } },
        },
        author: { name: "t" },
        comment: "project shop added",
      });
      const put = (path: string, body: unknown) => call("PUT", path, { body }, api);
      const fresh = (await call("GET", "/policies", {}, api)).json();
      expect(fresh.costs).toEqual({});
      expect(fresh.costDefaults).toEqual({ ticketUsd: 50, unusual: 3 });
      expect((await put("/policies/costs", { ticketUsd: 100, unusual: 4 })).statusCode).toBe(200);
      expect((await put("/policies/groups/web/costs", { ticketUsd: 20 })).statusCode).toBe(200);
      expect((await put("/projects/shop/costs", { unusual: null })).statusCode).toBe(200);
      const view = (await call("GET", "/policies", {}, api)).json();
      expect(view.costs).toEqual({ ticketUsd: 100, unusual: 4 });
      expect(view.groups[0].costs).toEqual({ ticketUsd: 20 });
      expect(view.projectCosts).toEqual({ shop: { unusual: null } });
      expect((await put("/policies/costs", { ticketUsd: 0 })).statusCode).toBe(400);
      expect((await put("/policies/costs", { unusual: 1.2 })).statusCode).toBe(400);
      expect((await put("/projects/ghost/costs", { ticketUsd: 5 })).statusCode).toBe(404);
      expect((await put("/projects/shop/costs", {})).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().projectCosts).toEqual({});
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 4)).toEqual(
        [
          "project shop: costs: ticket limit as the level above, unusual costs as the level above",
          "project shop: costs: ticket limit as the level above, no alert for unusual costs",
          "project group web: costs: $20 a ticket, unusual costs as the level above",
          "costs: $100 a ticket, alert at 4 times the usual",
        ],
      );
    });

    it("sets when autonomy is tightened, for all projects and a group", async () => {
      await start({ scm: { github: {} } });
      const latest = await settingsStore.latest();
      await settingsStore.write({
        base: latest?.version ?? 0,
        document: {
          projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
          policies: { groups: { web: { projects: ["shop"] } } },
        },
        author: { name: "t" },
        comment: "project shop added",
      });
      const put = (path: string, body: unknown) => call("PUT", path, { body }, api);
      const fresh = (await call("GET", "/policies", {}, api)).json();
      expect(fresh.autonomyDefaults).toEqual({ failureRate: 0.2, reworkRate: 0.5, window: 20 });
      expect((await put("/policies/autonomy", { failureRate: 0.1, window: 30 })).statusCode).toBe(
        200,
      );
      expect((await put("/policies/groups/web/autonomy", { reworkRate: null })).statusCode).toBe(
        200,
      );
      const view = (await call("GET", "/policies", {}, api)).json();
      expect(view.autonomy).toEqual({ failureRate: 0.1, window: 30 });
      expect(view.groups[0].autonomy).toEqual({ reworkRate: null });
      expect((await put("/policies/autonomy", { failureRate: 1.5 })).statusCode).toBe(400);
      expect((await put("/policies/autonomy", { window: 2 })).statusCode).toBe(400);
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 2)).toEqual(
        [
          "project group web: autonomy: failed as the level above, never for sent back, window as the level above",
          "autonomy: 10% failed, sent back as the level above, of the last 30",
        ],
      );
    });

    it("keeps limits of runs at once and priorities, for all projects, a group and a project", async () => {
      await start({ scm: { github: {} } });
      const latest = await settingsStore.latest();
      await settingsStore.write({
        base: latest?.version ?? 0,
        document: {
          projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
          policies: { groups: { web: { projects: ["shop"] } } },
        },
        author: { name: "t" },
        comment: "project shop added",
      });
      const put = (path: string, body: unknown) => call("PUT", path, { body }, api);
      expect((await put("/policies/runs", { max: 2 })).statusCode).toBe(200);
      expect(
        (await put("/policies/groups/web/runs", { max: 3, priority: "high" })).statusCode,
      ).toBe(200);
      expect((await put("/projects/shop/runs", { priority: "low" })).statusCode).toBe(200);
      const view = (await call("GET", "/policies", {}, api)).json();
      expect(view.runs).toEqual({ max: 2 });
      expect(view.groups[0].runs).toEqual({ max: 3, priority: "high" });
      expect(view.projectRuns).toEqual({ shop: { priority: "low" } });
      expect((await put("/policies/runs", { max: 0 })).statusCode).toBe(400);
      expect((await put("/policies/runs", { priority: "urgent" })).statusCode).toBe(400);
      expect((await put("/projects/ghost/runs", { max: 1 })).statusCode).toBe(404);
      // Nothing of its own: as its groups and the policies say.
      expect((await put("/projects/shop/runs", { priority: null })).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().projectRuns).toEqual({});
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 4)).toEqual(
        [
          "project shop: runs as its groups' and the policies'",
          "project shop: runs no limit of runs at once, priority low",
          "project group web: runs: at most 3 at once, priority high",
          "runs: at most 2 at once, priority as the level above",
        ],
      );
    });

    it("shows and keeps what models cost", async () => {
      await start();
      await api.close();
      api = await createApi({
        ...options,
        settings: settingsStore,
        models: async () => [
          { orgId: ids.org, slug: "shop", models: ["anthropic/claude-opus-5-5", "ollama/qwen3"] },
          { orgId: "00000000-0000-4000-8000-000000000000", slug: "other", models: ["x/secret"] },
        ],
      });
      const prices = async () => (await call("GET", "/prices", {}, api)).json();
      // Other tests' runs are in use too.
      type Used = { model: string };
      const usedOf = (view: { used: Used[] }, model: string) =>
        view.used.find((used) => used.model === model);
      const before = await prices();
      expect(before.changeable).toBe(true);
      expect(before.list).toContainEqual(
        expect.objectContaining({ model: "claude-opus-5-5", input: 4 }),
      );
      expect(before.used.map((used: Used) => used.model)).not.toContain("x/secret");
      expect(usedOf(before, "anthropic/claude-opus-5-5")).toMatchObject({
        projects: ["shop"],
        source: "list",
        price: { input: 4 },
      });
      expect(usedOf(before, "ollama/qwen3")).toMatchObject({
        source: "default",
        price: { input: 10, output: 50 },
      });

      const put = (body: unknown) => call("PUT", "/prices", { body }, api);
      expect((await put({ model: "ollama/*", price: { input: 0, output: 0 } })).statusCode).toBe(
        200,
      );
      expect((await put({ model: "*/*", price: { input: 20, output: 80 } })).statusCode).toBe(200);
      expect((await put({ model: "qwen3", price: { input: 0, output: 0 } })).statusCode).toBe(400);
      expect((await put({ model: "a/b", price: { input: -1, output: 0 } })).statusCode).toBe(400);
      const after = await prices();
      expect(usedOf(after, "ollama/qwen3")).toMatchObject({
        source: "pattern",
        from: "ollama/*",
        price: { input: 0 },
      });
      expect(after.default).toMatchObject({ input: 20, output: 80, source: "*/*" });
      expect((await put({ model: "ollama/*", price: null })).statusCode).toBe(200);
      expect((await prices()).set).toEqual({ "*/*": { input: 20, output: 80 } });
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 2)).toEqual(
        ["prices: ollama/* as listed", "prices: */* 20 in, 80 out per million tokens"],
      );

      // Set in nightmill.yaml: only there.
      await start({ prices: { "a/b": { input: 1, output: 1 } } });
      expect((await prices()).changeable).toBe(false);
      expect((await put({ model: "a/b", price: null })).statusCode).toBe(409);
    });

    it("keeps logins to private image registries, sealed for the runner", async () => {
      await start();
      const view = async () => (await call("GET", "/registries", {}, api)).json();
      const put = (registry: string, body: unknown) =>
        call("PUT", `/registries/images/${registry}`, { body }, api);
      const sealed = { v: 1, key: "k", nonce: "n", data: "d" };
      // Without the runner's key, nothing can be sealed for it.
      expect(await view()).toEqual({
        packages: null,
        images: [],
        sealingKey: null,
        changeable: true,
        source: "default",
      });
      expect((await put("ghcr.io", { username: "bot", password: sealed })).statusCode).toBe(409);

      await api.close();
      api = await createApi({
        ...options,
        settings: settingsStore,
        registrySealingKey: "runner-key",
      });
      expect((await put("ghcr.io", { username: "bot", password: "plain" })).statusCode).toBe(400);
      expect((await put("Not A Host", { username: "bot", password: sealed })).statusCode).toBe(400);
      expect((await put("ghcr.io", { username: "bot", password: sealed })).json()).toMatchObject({
        restart: true,
      });
      // An agent whose image comes from there.
      const image = `ghcr.io/acme/ours@sha256:${"c".repeat(64)}`;
      expect(
        (
          await call(
            "PUT",
            "/agents/ours",
            { body: { plugin: "custom", image, providers: ["openai"] } },
            api,
          )
        ).statusCode,
      ).toBe(200);
      expect(await view()).toMatchObject({
        images: [{ registry: "ghcr.io", username: "bot", agents: ["ours"] }],
        sealingKey: "runner-key",
      });
      // What it answers never has the sealed password in it.
      expect(JSON.stringify(await view())).not.toContain('"data"');
      expect((await call("DELETE", "/registries/images/ghcr.io", {}, api)).statusCode).toBe(200);
      expect((await call("DELETE", "/registries/images/ghcr.io", {}, api)).statusCode).toBe(404);
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 3)).toEqual(
        [
          "image registries: ghcr.io removed",
          "agents: ours added",
          "image registries: ghcr.io added, as bot",
        ],
      );

      // Only administrators.
      const as = await login("r@example.com", await accounts.add("r@example.com", "R", "reviewer"));
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/registries", { headers }, api)).statusCode).toBe(403);
      expect(
        (
          await call(
            "PUT",
            "/registries/images/ghcr.io",
            { body: { username: "x", password: sealed }, headers },
            api,
          )
        ).statusCode,
      ).toBe(403);
      await accounts.remove("r@example.com");
    });

    it("sets up package registries in the egress proxy, with who may read them", async () => {
      await start();
      const passed: unknown[] = [];
      const web: Record<string, Record<string, unknown>> = {};
      let down = false;
      await api.close();
      api = await createApi({
        ...options,
        settings: settingsStore,
        modelAccess: {
          status: async () => {
            if (down) throw new Error("connect ENOENT /run/nightmill/runner.sock");
            return {
              sealingKey: "proxy-key",
              credentials: {},
              registries: ["files", ...Object.keys(web)],
              webRegistries: web,
            };
          },
          set: async () => {},
          setRegistry: async (name, registry) => {
            if (name === "files") throw new ModelAccessError(409, "files is set in the file");
            const { sealed: _, ...rest } = registry as Record<string, unknown>;
            web[name] = rest;
            passed.push({ name, registry });
          },
          removeRegistry: async (name) => {
            delete web[name];
            passed.push({ removed: name });
          },
        },
      });
      const sealed = { v: 1, key: "k", nonce: "n", data: "d" };
      const put = (name: string, body: unknown) =>
        call("PUT", `/registries/packages/${name}`, { body }, api);
      expect(
        (await put("npm", { url: "https://npm.acme.test/", credential: "bearer", sealed }))
          .statusCode,
      ).toBe(204);
      expect(passed).toEqual([
        {
          name: "npm",
          registry: { url: "https://npm.acme.test/", credential: "bearer", sealed },
        },
      ]);
      // A credential that is not sealed never leaves the server.
      expect(
        (
          await put("npm", {
            url: "https://npm.acme.test/",
            credential: "bearer",
            sealed: "plain-token",
          })
        ).statusCode,
      ).toBe(400);
      expect((await put("Bad Name", { url: "https://x/", credential: "none" })).statusCode).toBe(
        400,
      );
      expect((await put("files", { url: "https://x/", credential: "none" })).statusCode).toBe(409);
      const view = (await call("GET", "/registries", {}, api)).json();
      expect(view.packages).toEqual({
        sealingKey: "proxy-key",
        changeable: true,
        registries: [
          { name: "files", source: "file", grantedTo: [] },
          {
            name: "npm",
            source: "web",
            url: "https://npm.acme.test/",
            credential: "bearer",
            grantedTo: [],
          },
        ],
      });
      expect(JSON.stringify(view)).not.toContain('"data"');
      const events = await db.pool.query<{ action: string; subject: string; details: unknown }>(
        "select action, subject, details from audit_events where action like 'package_registry.%' order by id",
      );
      expect(events.rows).toEqual([
        {
          action: "package_registry.set",
          subject: "npm",
          details: { url: "https://npm.acme.test/", credential: "bearer" },
        },
      ]);
      expect((await call("DELETE", "/registries/packages/npm", {}, api)).statusCode).toBe(204);
      expect(passed.at(-1)).toEqual({ removed: "npm" });

      // Without the proxy, the image registries still show.
      down = true;
      const without = (await call("GET", "/registries", {}, api)).json();
      expect(without.packages).toBeNull();
      expect(without.packageProblem).toMatch(/cannot be reached/);

      const as = await login("r@example.com", await accounts.add("r@example.com", "R", "reviewer"));
      expect(
        (
          await call(
            "PUT",
            "/registries/packages/npm",
            {
              body: { url: "https://npm.acme.test/", credential: "none" },
              headers: { cookie: as.cookie },
            },
            api,
          )
        ).statusCode,
      ).toBe(403);
      await accounts.remove("r@example.com");
    });

    it("shows and changes the company's agents", async () => {
      await start();
      await api.close();
      api = await createApi({
        ...options,
        settings: settingsStore,
        agentsInUse: async () => [{ slug: "shop", agents: ["developer"] }],
      });
      const view = async () => (await call("GET", "/agents", {}, api)).json();
      // As a new installation starts.
      expect(await view()).toMatchObject({
        agents: [{ name: "developer", plugin: "claude-code", otherModels: "opencode" }],
        plugins: ["claude-code", "opencode", "codex", "gemini-cli", "custom"],
        missingImages: expect.arrayContaining(["codex", "gemini-cli"]),
      });
      const put = (name: string, body: unknown) => call("PUT", `/agents/${name}`, { body }, api);
      expect(
        (await put("developer", { plugin: "claude-code", maxBudgetUsd: 5 })).json(),
      ).toMatchObject({ restart: true });
      expect((await put("local", { plugin: "opencode" })).statusCode).toBe(200);
      expect((await put("Bad Name", { plugin: "opencode" })).statusCode).toBe(400);
      expect((await put("local", { plugin: "opencode", maxBudgetUsd: 1 })).statusCode).toBe(400);
      expect((await view()).agents).toMatchObject([
        { name: "developer", maxBudgetUsd: 5, projects: ["shop"] },
        { name: "local", plugin: "opencode", projects: [] },
      ]);
      expect((await call("DELETE", "/agents/developer", {}, api)).json().error).toMatch(
        /shop works with developer/,
      );
      expect((await call("DELETE", "/agents/local", {}, api)).statusCode).toBe(200);
      expect((await settingsStore.history()).map((version) => version.comment).slice(0, 3)).toEqual(
        ["agents: local removed", "agents: local added", "agents: developer changed"],
      );

      // An agent of the company's own image, pinned by its digest.
      const image = `registry.example.com/agents/ours@sha256:${"c".repeat(64)}`;
      expect(
        (
          await put("ours", {
            plugin: "custom",
            image: "registry.example.com/agents/ours:1",
            providers: ["openai"],
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await put("ours", { plugin: "custom", image, providers: ["openai"] })).statusCode,
      ).toBe(200);
      expect((await view()).agents).toContainEqual(
        expect.objectContaining({
          name: "ours",
          plugin: "custom",
          custom: { image, command: [], providers: ["openai"] },
        }),
      );
      expect((await put("developer", { plugin: "claude-code", image })).statusCode).toBe(400);
      expect((await call("DELETE", "/agents/ours", {}, api)).statusCode).toBe(200);

      // Set in nightmill.yaml: only there.
      // Only administrators.
      const as = await login("q@example.com", await accounts.add("q@example.com", "Q", "reviewer"));
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/agents", { headers }, api)).statusCode).toBe(403);
      expect(
        (await call("PUT", "/agents/x", { body: { plugin: "opencode" }, headers }, api)).statusCode,
      ).toBe(403);
      expect((await call("DELETE", "/agents/x", { headers }, api)).statusCode).toBe(403);
      await accounts.remove("q@example.com");

      await start({ agents: { developer: { plugin: "claude-code" } } });
      expect((await view()).changeable).toBe(false);
      expect((await put("developer", { plugin: "opencode" })).statusCode).toBe(409);
    });

    it("names the MCP servers every project may use", async () => {
      await start();
      const put = (servers: unknown) => call("PUT", "/policies/mcp", { body: { servers } }, api);
      expect((await put(["issues", "docs", "issues"])).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().mcp).toEqual(["docs", "issues"]);
      expect((await put(["docs", "../x"])).statusCode).toBe(400);
      expect((await put(["docs", "sentry"])).statusCode).toBe(200);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "MCP servers: added sentry; removed issues",
        "MCP servers: added docs, issues",
      ]);
    });

    it("names the package registries runs may read, for all projects and a group", async () => {
      await start();
      const put = (registries: unknown, path = "/policies/registries") =>
        call("PUT", path, { body: { registries } }, api);
      expect((await put(["npm", "pypi", "npm"])).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().registries).toEqual(["npm", "pypi"]);
      expect((await put(["Npm"])).statusCode).toBe(400);
      expect((await put("npm")).statusCode).toBe(400);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "package registries: added npm, pypi",
      ]);
      const reviewer = await login(
        "pkg@example.com",
        await accounts.add("pkg@example.com", "P", "reviewer"),
      );
      expect(
        (
          await call(
            "PUT",
            "/policies/registries",
            { body: { registries: [] }, headers: { cookie: reviewer.cookie } },
            api,
          )
        ).statusCode,
      ).toBe(403);
      await accounts.remove("pkg@example.com");
    });

    it("keeps a library of stages, checked as far as they can be without a pipeline", async () => {
      await start();
      const stage = {
        kind: "review",
        prompt: "repo://.nightmill/pci.md",
        when: { paths: ["payments/**"] },
      };
      const put = (name: string, body: unknown) =>
        call("PUT", `/policies/stages/${name}`, { body }, api);
      const first = await put("pci-review", stage);
      expect(first.json()).toEqual({ version: 1 });
      expect((await call("GET", "/policies", {}, api)).json().stages).toEqual([
        { name: "pci-review", pack: null, stage, version: 1, earlier: [] },
      ]);
      // A change makes the next version; the one before stays, for projects that pin it.
      const stricter = { ...stage, onFail: { block: true } };
      await put("pci-review", stricter);
      await put("pci-review", stricter);
      const [versioned] = (await call("GET", "/policies", {}, api)).json().stages;
      expect(versioned).toEqual({
        name: "pci-review",
        pack: null,
        stage: stricter,
        version: 2,
        earlier: [
          { version: 1, stage, replacedBy: expect.any(String), replacedAt: expect.any(String) },
        ],
      });
      const unknown = await put("other", { kind: "review", colour: "red" });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error).toContain("colour");
      expect((await put("nested", { uses: "org://pci-review" })).statusCode).toBe(400);
      expect((await put("Bad", stage)).statusCode).toBe(400);
      expect((await call("DELETE", "/policies/stages/nope", {}, api)).statusCode).toBe(404);
      expect((await call("DELETE", "/policies/stages/pci-review", {}, api)).statusCode).toBe(200);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "library stage pci-review removed",
        "library stage pci-review saved unchanged",
        "library stage pci-review changed: version 2",
        "library stage pci-review added",
      ]);
      // Its versions went with it.
      expect((await settingsStore.latest())?.document).not.toHaveProperty([
        "policies",
        "stageVersions",
        "pci-review",
      ]);
    });

    it("tries an external stage as the editor has it, without saving it", async () => {
      await start();
      const tried: unknown[] = [];
      const testApi = await createApi({
        ...options,
        settings: settingsStore,
        testStage: async (name, system) => {
          tried.push({ name, system });
          if (system.kind === "servicenow") throw new Error("acme.service-now.com answered 401");
          return "changes.example.com took the signed test request (200)";
        },
      });
      const test = (body: unknown) => call("POST", "/policies/stages/test", { body }, testApi);
      const board = { kind: "external", url: "https://changes.example.com/n", secret: "board" };
      expect((await test({ name: "cab", stage: board })).json()).toEqual({
        ok: true,
        said: "changes.example.com took the signed test request (200)",
      });
      expect(tried).toEqual([
        { name: "cab", system: { kind: "webhook", url: board.url, secret: "board" } },
      ]);
      const servicenow = {
        kind: "external",
        secret: "sn",
        servicenow: { url: "https://acme.service-now.com" },
      };
      expect((await test({ name: "cab", stage: servicenow })).json()).toEqual({
        ok: false,
        said: "acme.service-now.com answered 401",
      });
      expect((await test({ name: "cab", stage: { kind: "review" } })).json().error).toBe(
        "only an `external` stage is tried here",
      );
      expect((await test({ name: "cab", stage: { kind: "external" } })).statusCode).toBe(400);
      await testApi.close();
    });

    it("takes stage packs once it could read them, and shows what another tag changes", async () => {
      await start();
      const content = (prompt: string) => ({
        stages: { "pci-review": { kind: "review", prompt } },
        flows: {},
      });
      const reads: string[] = [];
      const packApi = await createApi({
        ...options,
        settings: settingsStore,
        packs: {
          list: () => [
            {
              name: "acme",
              repository: "github.com/acme/stages",
              ref: "v1",
              commit: "a".repeat(40),
              content: content("repo://old.md"),
            },
          ],
          read: async (_name, _repository, ref) => {
            reads.push(ref);
            if (ref === "v0") throw new Error("github.com/acme/stages has no tag v0");
            return {
              commit: ref === "v2" ? "b".repeat(40) : "a".repeat(40),
              content: content(`repo://${ref}.md`),
            };
          },
          tags: async () => [
            { name: "v2", commit: "b".repeat(40) },
            { name: "v1", commit: "a".repeat(40) },
          ],
        },
      });
      const put = (name: string, body: unknown) =>
        call("PUT", `/policies/packs/${name}`, { body }, packApi);
      const refused = await put("acme", { repository: "github.com/acme/stages", ref: "v0" });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toBe(
        "cannot read the stage pack: github.com/acme/stages has no tag v0",
      );
      expect(
        (await put("Bad", { repository: "github.com/acme/stages", ref: "v1" })).statusCode,
      ).toBe(400);
      expect(
        (await put("acme", { repository: "github.com/acme/stages", ref: "v1" })).statusCode,
      ).toBe(200);
      const view = (await call("GET", "/policies", {}, packApi)).json();
      expect(view.packs).toEqual([
        {
          name: "acme",
          repository: "github.com/acme/stages",
          ref: "v1",
          scm: null,
          commit: "a".repeat(40),
          stages: ["pci-review"],
          flows: [],
          problem: null,
        },
      ]);
      expect((await call("GET", "/policies/packs/acme/tags", {}, packApi)).json().tags[0]).toEqual({
        name: "v2",
        commit: "b".repeat(40),
      });
      const preview = await call(
        "POST",
        "/policies/packs/acme/preview",
        { body: { ref: "v2" } },
        packApi,
      );
      expect(preview.json()).toEqual({
        commit: "b".repeat(40),
        changes: [
          {
            kind: "stage",
            name: "pci-review",
            change: "changed",
            before: { kind: "review", prompt: "repo://old.md" },
            after: { kind: "review", prompt: "repo://v2.md" },
          },
        ],
      });
      expect(
        (await put("acme", { repository: "github.com/acme/stages", ref: "v2" })).statusCode,
      ).toBe(200);
      // Until the restart, the server still has v1.
      expect((await call("GET", "/policies", {}, packApi)).json().packs[0].problem).toBe(
        "counts once nightmill restarts",
      );
      expect((await call("DELETE", "/policies/packs/acme", {}, packApi)).statusCode).toBe(200);
      expect((await call("DELETE", "/policies/packs/acme", {}, packApi)).statusCode).toBe(404);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "stage pack acme removed",
        `stage pack acme now at v2 (${"b".repeat(12)})`,
        `stage pack acme added at v1 (${"a".repeat(12)})`,
      ]);
      await packApi.close();
    });

    it("keeps flows: drafts, and the versions they are published as", async () => {
      await start();
      const stages = { build: { agent: "developer" }, check: { gate: "manual" } };
      const flows = async () => (await call("GET", "/policies", {}, api)).json().flows;
      const draft = await call(
        "PUT",
        "/policies/flows/standard",
        { body: { title: "Standard", stages } },
        api,
      );
      expect(draft.statusCode).toBe(200);
      expect(await flows()).toMatchObject([
        { name: "standard", title: "Standard", versions: [], draft: { stages, edges: null } },
      ]);
      expect((await call("POST", "/policies/flows/standard/publish", {}, api)).statusCode).toBe(
        200,
      );
      const edges = ["build -> check"];
      await call("PUT", "/policies/flows/standard", { body: { stages, edges } }, api);
      await call("POST", "/policies/flows/standard/publish", {}, api);
      const [flow] = await flows();
      expect(flow.versions.map((each: { version: number }) => each.version)).toEqual([1, 2]);
      expect(flow.versions[1]).toMatchObject({ edges, author: expect.any(String) });
      expect(flow.draft).toBeNull();
      expect((await call("POST", "/policies/flows/standard/publish", {}, api)).statusCode).toBe(
        404,
      );
      const wrong = await call(
        "PUT",
        "/policies/flows/other",
        { body: { stages: { build: { agent: "developer", colour: "red" } } } },
        api,
      );
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error).toContain("colour");
      await call("PUT", "/policies/flows/standard", { body: { stages } }, api);
      expect((await call("DELETE", "/policies/flows/standard/draft", {}, api)).statusCode).toBe(
        200,
      );
      expect((await call("DELETE", "/policies/flows/standard", {}, api)).statusCode).toBe(200);
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "flow standard removed",
        "flow standard: draft dropped",
        "flow standard: draft changed",
        "flow standard: version 2 published",
        "flow standard: draft changed",
        "flow standard: version 1 published",
        "flow standard: draft added",
      ]);
    });

    it("keeps a flow policy, for all projects and per group", async () => {
      await start();
      const set = (body: unknown, path = "/policies/flow-policy") =>
        call("PUT", path, { body }, api);
      expect((await set({ mode: "choose", offer: ["nightmill://quick"] })).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().flowPolicy).toEqual({
        mode: "choose",
        offer: ["nightmill://quick"],
        rules: [],
      });
      const empty = await set({ mode: "choose", offer: [] });
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error).toContain("offer at least one flow");
      expect((await set({ mode: "enforced" })).json().error).toContain("name the flow it enforces");
      expect((await set({ mode: "choose", offer: ["own"] })).statusCode).toBe(400);
      expect(
        (
          await set({
            mode: "enforced",
            flow: "org://standard",
            rules: [{ labels: ["bug"], flow: "nightmill://quick@1" }],
          })
        ).statusCode,
      ).toBe(200);
      expect((await call("DELETE", "/policies/flow-policy", {}, api)).statusCode).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().flowPolicy).toBeNull();
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "flow policy removed",
        "flow policy: flow org://standard enforced, 1 by labels",
        "flow policy: projects choose among nightmill://quick",
      ]);
    });

    it("keeps skills with what they are for", async () => {
      await start();
      const skill = {
        description: "When release notes are asked for.",
        text: "Group by feature.",
        required: false,
      };
      expect(
        (await call("PUT", "/policies/skills/release-notes", { body: skill }, api)).statusCode,
      ).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().skills).toEqual([
        { name: "release-notes", ...skill },
      ]);
      const missing = { text: "x", required: false };
      expect((await call("PUT", "/policies/skills/other", { body: missing }, api)).statusCode).toBe(
        400,
      );
      expect((await call("PUT", "/policies/tools/other", { body: skill }, api)).statusCode).toBe(
        400,
      );
      expect((await call("DELETE", "/policies/skills/release-notes", {}, api)).statusCode).toBe(
        200,
      );
      expect((await settingsStore.history()).map((version) => version.comment)).toEqual([
        "skill release-notes removed",
        "skill release-notes added",
      ]);
    });

    it("lets a group's maintainers change its flows, stages and flow policy, no looser than the company's", async () => {
      await start({
        scm: { github: {} },
        projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
      });
      const stage = { kind: "review", prompt: "repo://pci.md" };
      // The company's part, by an administrator.
      await call("PUT", "/policies/stages/pci", { body: stage }, api);
      await call(
        "PUT",
        "/policies/flow-policy",
        { body: { mode: "choose", offer: ["nightmill://quick", "nightmill://secure"] } },
        api,
      );
      await call("PUT", "/policies/groups/other", { body: { projects: [] } }, api);
      await call("PUT", "/policies/groups/other/stages/a11y", { body: stage }, api);
      expect(
        (
          await call(
            "PUT",
            "/policies/groups/web",
            { body: { projects: ["shop"], maintainers: ["user:m@example.com", "bad"] } },
            api,
          )
        ).statusCode,
      ).toBe(400);
      await call(
        "PUT",
        "/policies/groups/web",
        { body: { projects: ["shop"], maintainers: ["user:M@example.com"] } },
        api,
      );
      const as = await login("m@example.com", await accounts.add("m@example.com", "M", "viewer"));
      const headers = { cookie: as.cookie };
      const view = (await call("GET", "/policies", { headers }, api)).json();
      expect(view.maintains).toEqual(["web"]);
      expect(view.groups.find((g: { name: string }) => g.name === "web").maintainers).toEqual([
        "user:M@example.com",
      ]);
      const put = (path: string, body: unknown) => call("PUT", path, { body, headers }, api);
      expect((await put("/policies/groups/web/stages/checkout", stage)).statusCode).toBe(200);
      // Neither the company's names nor another group's: those would replace them.
      const company = await put("/policies/groups/web/stages/pci", stage);
      expect(company.statusCode).toBe(403);
      expect(company.json().error).toMatch(/has a stage pci: as a maintainer, use another name/);
      expect((await put("/policies/groups/web/stages/a11y", stage)).statusCode).toBe(403);
      // A stage the group's minimum requires: an administrator's to change.
      await call("PUT", "/policies/groups/web/stages/secrets", { body: stage }, api);
      await call(
        "PUT",
        "/policies/groups/web/minimum",
        { body: { gate: "auto", autoApprove: "medium", autoMerge: true, library: ["secrets"] } },
        api,
      );
      const required = await put("/policies/groups/web/stages/secrets", { kind: "review" });
      expect(required.json().error).toBe(
        "the policies require the stage org://secrets: only an administrator changes it",
      );
      expect(
        (await put("/policies/groups/web/flows/fast", { stages: { a: { agent: "developer" } } }))
          .statusCode,
      ).toBe(200);
      // Not a check: it runs an image of its author's choosing on the projects' code.
      const scan = { kind: "check", image: `registry.example.com/s@sha256:${"a".repeat(64)}` };
      const check = await put("/policies/groups/web/stages/scan", scan);
      expect(check.statusCode).toBe(403);
      expect(check.json().error).toBe(
        "a `check` stage runs an image on the projects' code: an administrator adds it, or allows registries for checks",
      );
      expect(
        (await put("/policies/groups/web/flows/scanned", { stages: { scan } })).statusCode,
      ).toBe(403);
      // Only administrators say which registries checks may come from.
      const registries = { registries: ["ghcr.io/acme/"] };
      expect((await put("/policies/check-registries", registries)).statusCode).toBe(403);
      expect(
        (await call("PUT", "/policies/check-registries", { body: { registries: ["nope"] } }, api))
          .statusCode,
      ).toBe(400);
      expect(
        (await call("PUT", "/policies/check-registries", { body: registries }, api)).statusCode,
      ).toBe(200);
      expect((await call("GET", "/policies", {}, api)).json().checkRegistries).toEqual([
        "ghcr.io/acme/",
      ]);
      // Then a maintainer adds checks with images from them, and only those.
      const ours = { kind: "check", image: `ghcr.io/acme/scan@sha256:${"b".repeat(64)}` };
      expect((await put("/policies/groups/web/stages/ours", ours)).statusCode).toBe(200);
      const lookalike = { ...ours, image: `ghcr.io/acme-evil/scan@sha256:${"b".repeat(64)}` };
      const refused = await put("/policies/groups/web/stages/evil", lookalike);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toBe(
        "a `check` stage's image comes from a registry for checks: ghcr.io/acme/",
      );
      expect((await put("/policies/groups/web/stages/scan", scan)).statusCode).toBe(403);
      await call("PUT", "/policies/check-registries", { body: { registries: [] } }, api);
      await call("DELETE", "/policies/groups/web/stages/ours", {}, api);
      // Nor an external stage: it sends the projects' data out.
      const board = { kind: "external", url: "https://changes.example.com/n", secret: "board" };
      const external = await put("/policies/groups/web/stages/board", board);
      expect(external.statusCode).toBe(403);
      expect(external.json().error).toBe(
        "an `external` stage sends the projects' data to another system: an administrator adds it",
      );
      // One that asks the projects' own CI/CD sends nothing out: a maintainer may add it.
      const environment = { kind: "external", pipeline: { workflow: "approve.yml" } };
      expect((await put("/policies/groups/web/stages/production", environment)).statusCode).toBe(
        200,
      );
      expect(
        (await call("PUT", "/policies/groups/web/stages/scan", { body: scan }, api)).statusCode,
      ).toBe(200);
      expect(
        (await call("POST", "/policies/groups/web/flows/fast/publish", { headers }, api))
          .statusCode,
      ).toBe(200);
      // As strict as the company's, or stricter.
      expect(
        (
          await put("/policies/groups/web/flow-policy", {
            mode: "choose",
            offer: ["nightmill://secure"],
          })
        ).statusCode,
      ).toBe(200);
      const open = await put("/policies/groups/web/flow-policy", { mode: "open" });
      expect(open.statusCode).toBe(403);
      expect(open.json().error).toMatch(/only among the flows it offers/);
      const other = await put("/policies/groups/web/flow-policy", {
        mode: "enforced",
        flow: "org://fast",
      });
      expect(other.json().error).toMatch(/^the organization does not offer org:\/\/fast/);
      // Nothing else: not the company's part, another group, or the group's minimum.
      expect((await put("/policies/stages/x", stage)).statusCode).toBe(403);
      expect((await put("/policies/groups/other/stages/x", stage)).statusCode).toBe(403);
      expect(
        (
          await put("/policies/groups/web/minimum", {
            gate: "auto",
            autoApprove: "medium",
            autoMerge: true,
          })
        ).statusCode,
      ).toBe(403);
      expect((await put("/policies/groups/web", { projects: [] })).statusCode).toBe(403);
      const history = (await settingsStore.history()).map((version) => version.comment);
      expect(history[0]).toBe(
        "project group web: flow policy: projects choose among nightmill://secure",
      );
      await accounts.remove("m@example.com");
    });

    it("checks a project's own flow as the project would take it", async () => {
      await start({
        scm: { github: {} },
        projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
      });
      await call(
        "PUT",
        "/policies/stages/secrets",
        { body: { agent: "reviewer", verifies: true } },
        api,
      );
      await call("PUT", "/policies/groups/web", { body: { projects: ["shop"] } }, api);
      await call(
        "PUT",
        "/policies/groups/web/minimum",
        { body: { gate: "auto", autoApprove: "medium", autoMerge: true, library: ["secrets"] } },
        api,
      );
      const list = { stages: { build: { agent: "developer" }, merge: { kind: "merge" } } };
      const checked = (
        await call("POST", "/setup/projects/shop/flow/check", { body: list }, api)
      ).json();
      expect(checked.problems).toEqual([]);
      expect(checked.picture.nodes.map(({ id }: { id: string }) => id)).toEqual([
        "@start",
        "build",
        "secrets",
        "merge",
        "@end",
      ]);
      expect(
        (await call("POST", "/setup/projects/none/flow/check", { body: list }, api)).statusCode,
      ).toBe(404);
      const inline = {
        stages: {
          build: { agent: "developer" },
          scan: { kind: "check", image: `registry.example.com/s@sha256:${"a".repeat(64)}` },
        },
      };
      const refused = (
        await call("POST", "/setup/projects/shop/flow/check", { body: inline }, api)
      ).json();
      expect(refused.problems[0]).toEqual({
        path: "stages.scan.kind",
        message: expect.stringContaining("your organization defines it"),
      });
      const as = await login("v@example.com", await accounts.add("v@example.com", "V", "viewer"));
      expect(
        (
          await call(
            "POST",
            "/setup/projects/shop/flow/check",
            { body: list, headers: { cookie: as.cookie } },
            api,
          )
        ).statusCode,
      ).toBe(403);
      await accounts.remove("v@example.com");
    });

    it("checks a flow as projects of a scope would take it, and draws it", async () => {
      await start({ scm: { github: {} } });
      await call(
        "PUT",
        "/policies/stages/secrets",
        { body: { agent: "reviewer", verifies: true } },
        api,
      );
      await call("PUT", "/policies/groups/web", { body: { projects: [] } }, api);
      await call(
        "PUT",
        "/policies/groups/web/minimum",
        { body: { gate: "auto", autoApprove: "medium", autoMerge: true, library: ["secrets"] } },
        api,
      );
      const as = await login("v@example.com", await accounts.add("v@example.com", "V", "viewer"));
      const headers = { cookie: as.cookie };
      const flow = {
        stages: {
          build: { agent: "developer" },
          lost: { agent: "reviewer", verifies: true },
          merge: { kind: "merge" },
        },
        edges: ["start -> build", "build -> merge", "merge -> end"],
      };
      const all = (
        await call("POST", "/policies/flows/check", { body: flow, headers }, api)
      ).json();
      expect(all.problems).toEqual([{ path: "edges", message: "`lost` can never be reached" }]);
      expect(all.picture.nodes.map(({ id }: { id: string }) => id)).toEqual([
        "@start",
        "build",
        "lost",
        "merge",
        "@end",
      ]);
      // In the group, its required stage is added where projects get it.
      const list = { stages: { build: { agent: "developer" }, merge: { kind: "merge" } } };
      const web = (
        await call("POST", "/policies/groups/web/flows/check", { body: list, headers }, api)
      ).json();
      expect(web.problems).toEqual([]);
      expect(web.picture.nodes.map(({ id }: { id: string }) => id)).toEqual([
        "@start",
        "build",
        "secrets",
        "merge",
        "@end",
      ]);
      expect(
        (await call("POST", "/policies/groups/none/flows/check", { body: list, headers }, api))
          .statusCode,
      ).toBe(404);
      expect(
        (
          await call(
            "POST",
            "/policies/flows/check",
            { body: { stages: { a: { kind: "x" } } }, headers },
            api,
          )
        ).json().picture,
      ).toBeNull();
      await accounts.remove("v@example.com");
    });

    it("may be read by everyone, changed by admins", async () => {
      await start();
      const as = await login("r@example.com", await accounts.add("r@example.com", "R", "viewer"));
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/policies", { headers }, api)).statusCode).toBe(200);
      const body = { text: "x", required: false };
      expect((await call("PUT", "/policies/principles/x", { body, headers }, api)).statusCode).toBe(
        403,
      );
      await accounts.remove("r@example.com");
    });
  });

  describe("audit log", () => {
    const latest = async (count: number, api = app) =>
      (
        (await call("GET", "/audit", {}, api)).json().events as {
          actor: string;
          action: string;
          subject: string;
          details: unknown;
        }[]
      )
        .slice(0, count)
        .map(({ actor, action, subject, details }) => ({ actor, action, subject, details }));

    it("records what administrators do to accounts, and the command line", async () => {
      await call("POST", "/users", { body: { email: "audited@example.com", role: "viewer" } });
      await call("PUT", "/users/audited%40example.com/role", { body: { role: "reviewer" } });
      await call("PUT", "/users/audited%40example.com/role", { body: { role: "reviewer" } }); // no change
      await call("POST", "/users/audited%40example.com/password");
      await accounts.remove("audited@example.com");
      expect(await latest(4)).toEqual([
        {
          actor: "the command line",
          action: "user.removed",
          subject: "audited@example.com",
          details: {},
        },
        {
          actor: "Jo@example.com",
          action: "user.password_reset",
          subject: "audited@example.com",
          details: {},
        },
        {
          actor: "Jo@example.com",
          action: "user.role_changed",
          subject: "audited@example.com",
          details: { role: "reviewer", before: "viewer" },
        },
        {
          actor: "Jo@example.com",
          action: "user.added",
          subject: "audited@example.com",
          details: { role: "viewer" },
        },
      ]);
    });

    it("records stored settings and secrets, never their values", async () => {
      const store = new SecretStore({ pool: db.pool, key: randomBytes(32) });
      const jo = await db.pool.query<{ id: string }>(
        "select id from users where lower(email) = 'jo@example.com'",
      );
      await store.set("oidc_client_secret", "very secret", {
        id: jo.rows[0]?.id as string,
        name: "jo@example.com",
      });
      await store.remove("oidc_client_secret");
      const settings = new SettingsStore({ pool: db.pool, file: {}, source: "nightmill.yaml" });
      const base = (await settings.latest())?.version ?? 0;
      await settings.write({
        base,
        document: {},
        author: { name: "the command line" },
        comment: "nothing",
      });
      expect(await latest(3)).toEqual([
        {
          actor: "the command line",
          action: "settings.stored",
          subject: `version ${base + 1}`,
          details: { comment: "nothing" },
        },
        {
          actor: "the command line",
          action: "secret.removed",
          subject: "oidc_client_secret",
          details: {},
        },
        {
          actor: "jo@example.com",
          action: "secret.set",
          subject: "oidc_client_secret",
          details: {},
        },
      ]);
      expect(JSON.stringify((await call("GET", "/audit")).json())).not.toContain("very secret");
    });

    it("records what the identity provider decides, and a password one changes oneself", async () => {
      const identity = {
        issuer: "https://login.example.com",
        subject: "sso-audit",
        email: "sso-audit@example.com",
        name: "Sam",
      };
      await accounts.loginWith({ ...identity, roles: ["viewer"] });
      await accounts.loginWith({ ...identity, roles: ["viewer"] }); // nothing changed
      await accounts.loginWith({ ...identity, roles: ["reviewer"] });
      const secret = await accounts.add("self@example.com", undefined, "viewer");
      const token = await accounts.login("self@example.com", secret);
      await accounts.changePassword("self@example.com", {
        current: secret,
        next: "a long new password of mine",
        token: token as string,
      });
      expect(await latest(4)).toEqual([
        {
          actor: "self@example.com",
          action: "user.password_changed",
          subject: "self@example.com",
          details: {},
        },
        {
          actor: "the command line",
          action: "user.added",
          subject: "self@example.com",
          details: { role: "viewer" },
        },
        {
          actor: "the identity provider",
          action: "user.role_changed",
          subject: "sso-audit@example.com",
          details: { role: "reviewer", before: "viewer" },
        },
        {
          actor: "the identity provider",
          action: "user.added",
          subject: "sso-audit@example.com",
          details: { role: "viewer" },
        },
      ]);
    });

    it("cannot be changed afterwards", async () => {
      await expect(db.pool.query("update audit_events set actor_name = 'nobody'")).rejects.toThrow(
        /append-only/,
      );
      await expect(db.pool.query("delete from audit_events")).rejects.toThrow(/append-only/);
      await expect(db.pool.query("truncate audit_events")).rejects.toThrow(/append-only/);
    });

    it("says whether the hash chain holds, signed, and gives the entries to a SIEM", async () => {
      const signer = new EvidenceSigner(Buffer.alloc(32, 3));
      const api = await createApi({ ...options, auditSigner: signer });
      const check = (await call("GET", "/audit/verify", {}, api)).json();
      expect(check).toMatchObject({ ok: true, head: { seq: check.entries } });
      expect(check.entries).toBeGreaterThan(0);
      expect(verifyEvidence(check, signer.publicKey)).toBe(true);
      expect(verifyEvidence({ ...check, entries: check.entries + 1 }, signer.publicKey)).toBe(
        false,
      );
      const page = (await call("GET", "/audit/export?after=0&limit=2", {}, api)).json();
      expect(page.entries.map(({ seq }: { seq: number }) => seq)).toEqual([1, 2]);
      expect(page.next).toBe(2);
      const all = (await call("GET", "/audit/export?after=2&limit=1000", {}, api)).json();
      expect(all.entries.at(-1).hash).toBe(check.head.hash);
      // Without a key, unsigned; and for administrators only.
      expect((await call("GET", "/audit/verify")).json().signature).toBeNull();
      const as = await login(
        "chain@example.com",
        await accounts.add("chain@example.com", "C", "operations"),
      );
      const headers = { cookie: as.cookie };
      expect((await call("GET", "/audit/verify", { headers }, api)).statusCode).toBe(403);
      expect((await call("GET", "/audit/export", { headers }, api)).statusCode).toBe(403);
      await accounts.remove("chain@example.com");
    });

    it("pages back in time, for administrators only", async () => {
      for (const n of [1, 2, 3]) await accounts.add(`page${n}@example.com`, undefined, "viewer");
      const first = (await call("GET", "/audit?limit=2")).json() as {
        events: { id: number }[];
        more: boolean;
      };
      expect(first.events).toHaveLength(2);
      expect(first.more).toBe(true);
      const ids_ = first.events.map(({ id }) => id);
      expect(ids_).toEqual([...ids_].sort((a, b) => b - a));
      const before = ids_[1] as number;
      const next = (await call("GET", `/audit?before=${before}&limit=2`)).json() as {
        events: { id: number }[];
      };
      expect(next.events[0]?.id).toBeLessThan(before);
      expect((await call("GET", "/audit?before=nope")).statusCode).toBe(400);

      const secret = await accounts.add("auditviewer@example.com", undefined, "reviewer");
      const reviewer = (await login("auditviewer@example.com", secret)).cookie;
      expect((await call("GET", "/audit", { headers: { cookie: reviewer } })).statusCode).toBe(403);
    });
  });
});
