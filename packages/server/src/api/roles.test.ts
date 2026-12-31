import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFactoryYaml } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../engine/engine.js";
import { RunLogs } from "../factory/run-logs.js";
import { SettingsStore } from "../instance/settings.js";
import { Accounts } from "./accounts.js";
import { DEFAULT_ROLES, RoleCatalog, together, weakest } from "./roles.js";
import { type ApiOptions, createApi } from "./server.js";
import type { RolesView, SessionView, TicketDetailView, TicketView } from "./types.js";

const parsed = parseFactoryYaml(`
version: 1
models: { default: anthropic/claude-opus-5-5 }
stages:
  story: { agent: developer, delivers: docs/stories/<ticket>.md, questions: true }
  implement: { agent: developer, questions: true }
  signoff: { gate: manual, approvers: ["user:boss@example.com"] }
`);
if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
const { config } = parsed;

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const HOST = "localhost:7080";

describe("roles", () => {
  it("give together the most access, and every gate of each", () => {
    const roles = new RoleCatalog();
    const po = roles.permissionsOf(["product-owner"]);
    expect(po).toMatchObject({ access: "reviewer", answers: true });
    expect([...po.gates]).toEqual(["requirements", "verification"]);
    const both = roles.permissionsOf(["product-owner", "developer", "gone"]);
    expect([...both.gates].sort()).toEqual(["code", "requirements", "verification"]);
    expect(roles.permissionsOf(["gone"]).access).toBeUndefined();
    expect(roles.accessOf(["stakeholder", "admin"])).toBe("admin");
    expect(together(po, roles.permissionsOf(["operations"])).gates.has("deploy")).toBe(true);
    // In two organizations at once, only what both give.
    expect([...weakest([both, po]).gates].sort()).toEqual(["requirements", "verification"]);
    expect(weakest([both, roles.permissionsOf([])]).access).toBeUndefined();
  });

  it("are the defaults until the settings name others; the built-in ones stay", () => {
    expect(Object.keys(new RoleCatalog().roles)).toEqual([
      ...Object.keys(DEFAULT_ROLES),
      "viewer",
      "reviewer",
      "admin",
    ]);
    const own = new RoleCatalog({
      qa: { title: "QA", access: "reviewer", gates: ["verification"], answers: false },
      boss: { title: "Boss", access: "admin", gates: [], answers: false },
    });
    expect(own.has("product-owner")).toBe(false);
    expect(own.adminRoles().sort()).toEqual(["admin", "boss"]);
  });
});

describe.skipIf(!databaseUrl)("company roles in the API", () => {
  let db: TestDatabase;
  let engine: Engine;
  let directory: string;
  let app: FastifyInstance;
  let accounts: Accounts;
  let projectId = "";
  let orgId = "";
  const cookies: Record<string, string> = {};
  let counter = 0;

  const call = (
    who: string,
    method: "GET" | "POST" | "PUT",
    url: string,
    body?: unknown,
    api = app,
  ) =>
    api.inject({
      method,
      url: `/api/v1${url}`,
      headers: { host: HOST, cookie: cookies[who] ?? "" },
      ...(body === undefined ? {} : { payload: body as object }),
    });

  async function ticket() {
    const externalId = `t-${++counter}`;
    const { ticketId } = await engine.store.importTicket({
      orgId,
      projectId,
      tracker: "git",
      ticket: { externalId, title: `Title ${externalId}`, body: "", labels: [] },
    });
    return ticketId;
  }
  async function toGate(id: string, stage: string) {
    const run = { stage, attempt: 1 };
    const change = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };
    await engine.store.submit(id, { type: "run.succeeded", ...run }, { type: "agent" });
    await engine.store.submit(id, { type: "change.published", ...run, change }, { type: "system" });
  }
  const approve = (who: string, id: string, stage: string, attempt = 1) =>
    call(who, "POST", `/tickets/${id}/decision`, { stage, attempt, decision: "approved" });

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const insert = async (text: string, values: unknown[]) =>
      (await db.pool.query(`${text} returning id`, values)).rows[0].id as string;
    orgId = await insert("insert into organizations (slug, name) values ($1, $1)", ["default"]);
    projectId = await insert("insert into projects (org_id, slug, name) values ($1, $2, $2)", [
      orgId,
      "shop",
    ]);
    engine = new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers: {} as never,
      logger: silent,
    });
    await engine.migrate();
    directory = await mkdtemp(join(tmpdir(), "nightmill-roles-"));
    accounts = new Accounts(db.pool);
    const options: ApiOptions = {
      pool: db.pool,
      store: engine.store,
      accounts,
      logs: new RunLogs({ directory, logger: silent }),
      agent: async () => undefined,
      approvers: {},
      isConfigured: (slug) => slug === "shop",
      startEval: async () => ({ eval: "e1" }),
      readChanges: async () => ({}) as never,
      tasks: async () => [],
      budgetOf: () => undefined,
      publicUrl: `http://${HOST}`,
      logger: silent,
      // A stakeholder is a developer in this project.
      projectRoles: () => ({
        shop: { developer: ["user:sam@example.com"], viewer: ["everyone"] },
      }),
    };
    app = await createApi(options);
    for (const [who, role] of [
      ["admin", "admin"],
      ["po", "product-owner"],
      ["dev", "developer"],
      ["ops", "operations"],
      ["sam", "stakeholder"],
      ["boss", "developer"],
    ] as const) {
      const email = `${who}@example.com`;
      const password = await accounts.add(email, who, role);
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/session",
        headers: { host: HOST },
        payload: { email, password },
      });
      cookies[who] = String(response.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("let only the roles that decide a kind of gate decide it", async () => {
    const id = await ticket();
    await toGate(id, "story");
    const view = (await call("po", "GET", `/tickets/${id}`)).json() as TicketDetailView;
    expect(view.pipeline?.map(({ name, gate }) => `${name} ${gate}`)).toEqual([
      "story requirements",
      "implement code",
      "signoff code",
    ]);
    expect(view.may).toEqual({ decide: true, answer: false });
    const may = async (who: string) =>
      ((await call(who, "GET", `/tickets/${id}`)).json() as TicketDetailView).may;
    expect(await may("dev")).toEqual({ decide: false, answer: false });
    const inbox = async (who: string) =>
      (
        (await call(who, "GET", "/tickets?status=waiting")).json() as { tickets: TicketView[] }
      ).tickets.find((listed) => listed.id === id)?.may;
    expect(await inbox("po")).toEqual({ decide: true, answer: false });
    expect(await inbox("dev")).toEqual({ decide: false, answer: false });

    // The story: the product owner, not the developer.
    const refused = await approve("dev", id, "story");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("your roles do not decide requirements gates");
    expect((await approve("ops", id, "story")).statusCode).toBe(403);
    expect((await approve("po", id, "story")).statusCode).toBe(200);

    // The code: the developer, never the product owner.
    await toGate(id, "implement");
    expect((await approve("po", id, "implement")).json().error).toBe(
      "your roles do not decide code gates",
    );
    expect((await approve("sam", id, "implement")).statusCode).toBe(200); // a developer here

    // Approvers named in factory.yaml decide, whatever their roles; a manual stage waits at once.
    const waiting = (await call("dev", "GET", `/tickets/${id}`)).json() as TicketDetailView;
    expect(waiting).toMatchObject({ stage: "signoff", phase: "manual" });
    expect(waiting.may).toEqual({ decide: false, answer: false });
    expect(await may("boss")).toEqual({ decide: true, answer: false });
    const refusedHere = await approve("dev", id, "signoff", waiting.attempt);
    expect(refusedHere.json().error).toBe("only the approvers of `signoff` may decide this");
    expect((await approve("boss", id, "signoff", waiting.attempt)).statusCode).toBe(200);
  });

  it("let those that answer the agents answer, also where they decide nothing", async () => {
    const id = await ticket();
    await toGate(id, "story");
    await approve("po", id, "story");
    const questions = [{ question: "405 or 404?", options: ["405", "404"] }];
    await engine.store.submit(
      id,
      { type: "run.asked", stage: "implement", attempt: 1, questions },
      { type: "agent" },
    );
    const answer = (who: string) =>
      call(who, "POST", `/tickets/${id}/answers`, {
        stage: "implement",
        attempt: 1,
        answers: ["404"],
      });
    const may = async (who: string) =>
      ((await call(who, "GET", `/tickets/${id}`)).json() as TicketDetailView).may;
    expect(await may("po")).toEqual({ decide: false, answer: true });
    expect(await may("ops")).toEqual({ decide: false, answer: false });
    expect((await answer("ops")).json().error).toBe(
      "your roles do not answer the agents of code stages",
    );
    expect((await answer("po")).statusCode).toBe(200);
  });

  it("are in the session, and only a stakeholder's own outside the project", async () => {
    const po = (await call("po", "GET", "/session")).json() as SessionView;
    expect(po).toMatchObject({
      role: "reviewer",
      roles: ["product-owner"],
      gates: ["requirements", "verification"],
      answers: true,
    });
    const sam = (await call("sam", "GET", "/session")).json() as SessionView;
    expect(sam).toMatchObject({ role: "viewer", gates: [], projectRoles: { shop: "reviewer" } });
  });

  it("are listed for everyone, with how many have each", async () => {
    const view = (await call("sam", "GET", "/roles")).json() as RolesView;
    expect(view.changeable).toBe(false); // no stored settings here
    expect(view.roles.find(({ name }) => name === "developer")).toMatchObject({
      title: "Developer",
      access: "reviewer",
      gates: ["code"],
      builtIn: false,
      people: 2,
    });
    expect(view.roles.find(({ name }) => name === "admin")).toMatchObject({ builtIn: true });
  });

  it("are given to people by name, and only those there are", async () => {
    await call("admin", "POST", "/users", { email: "new@example.com", role: "architect" });
    const users = (await call("admin", "GET", "/users")).json() as {
      users: { email: string; role: string; roles: string[] }[];
    };
    expect(users.users.find(({ email }) => email === "new@example.com")).toMatchObject({
      role: "reviewer",
      roles: ["architect"],
    });
    const unknown = await call("admin", "PUT", "/users/new%40example.com/role", { role: "boss" });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/there is no role boss/);
  });
});

describe.skipIf(!databaseUrl)("changing the roles", () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  let cookie = "";
  const boss = { title: "Boss", access: "admin", gates: [], answers: false } as const;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    await db.pool.query("insert into organizations (slug, name) values ('default', 'default')");
    // The only administrator is one through a role of the company's.
    const accounts = new Accounts(db.pool, new RoleCatalog({ boss }));
    const password = await accounts.add("boss@example.com", "Boss", "boss");
    app = await createApi({
      pool: db.pool,
      store: {} as never,
      accounts,
      logs: {} as never,
      agent: async () => undefined,
      approvers: {},
      isConfigured: () => false,
      startEval: {} as never,
      readChanges: {} as never,
      tasks: async () => [],
      budgetOf: () => undefined,
      publicUrl: `http://${HOST}`,
      logger: silent,
      settings: new SettingsStore({ pool: db.pool, file: {}, source: "nightmill.yaml" }),
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/session",
      headers: { host: HOST },
      payload: { email: "boss@example.com", password },
    });
    cookie = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it("keeps someone who may change everything", async () => {
    const put = (roles: unknown) =>
      app.inject({
        method: "PUT",
        url: "/api/v1/roles",
        headers: { host: HOST, cookie },
        payload: { roles },
      });
    const lowered = await put({ boss: { ...boss, access: "reviewer" } });
    expect(lowered.statusCode).toBe(409);
    expect(lowered.json().error).toBe("nobody would be an administrator any more");
    expect((await put({ boss: { ...boss, title: "Chief" } })).statusCode).toBe(200);
  });
});
