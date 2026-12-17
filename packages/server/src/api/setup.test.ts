import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { type ApiOptions, createApi } from "./server.js";
import { generateSetupCode, SetupCode } from "./setup.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const HOST = "localhost:7080";

describe("setup code", () => {
  it("is long, readable and new each time", () => {
    const code = generateSetupCode();
    expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){5}[A-HJ-NP-Z2-9]{4}$/);
    expect(generateSetupCode()).not.toBe(code);
  });

  it("takes the code however it is typed, and always the right one", () => {
    const lines: string[] = [];
    const setup = new SetupCode();
    setup.start("https://mill.example.com", {
      ...silent,
      info: (_message, fields) => lines.push(String(fields?.setupCode)),
    });
    const code = lines[0] as string;
    expect(() => setup.check(code.toLowerCase().replaceAll("-", " "))).not.toThrow();
    for (let i = 0; i < 10; i++) expect(() => setup.check("WRONG")).toThrow(/wrong setup code/);
    expect(() => setup.check("WRONG")).toThrow(/too many/);
    // Who tries many must not lock out who has the code.
    expect(() => setup.check(code)).not.toThrow();
    setup.end();
    expect(setup.active).toBe(false);
  });
});

describe.skipIf(!databaseUrl)("setting up the first administrator", () => {
  let db: TestDatabase;
  let accounts: Accounts;
  const apis: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    await db.pool.query("insert into organizations (slug, name) values ('default', 'Default')");
    accounts = new Accounts(db.pool);
  }, 60_000);

  afterEach(async () => {
    await Promise.all(apis.splice(0).map((api) => api.close()));
    for (const table of ["sessions", "user_identities", "user_passwords", "memberships", "users"]) {
      await db.pool.query(`delete from ${table}`);
    }
  });

  afterAll(async () => {
    await db?.drop();
  });

  /** An API, and the code it logged, if it did. */
  async function start() {
    const logged: { message: string; code: string }[] = [];
    const api = await createApi({
      pool: db.pool,
      accounts,
      publicUrl: "http://localhost:7080",
      logger: {
        ...silent,
        info: (message: string, fields?: Record<string, unknown>) => {
          if (fields?.setupCode) logged.push({ message, code: String(fields.setupCode) });
        },
      },
    } as unknown as ApiOptions);
    apis.push(api);
    const call = (method: "GET" | "POST", url: string, body?: object) =>
      api.inject({
        method,
        url: `/api/v1${url}`,
        headers: { host: HOST },
        ...(body === undefined ? {} : { payload: body }),
      });
    return { api, call, logged };
  }

  const admin = { name: "Ada", email: "ada@example.com", password: "a long password here" };

  it("logs a link with the code, and makes the first administrator with it", async () => {
    const { call, logged } = await start();
    expect(logged).toHaveLength(1);
    const { message, code } = logged[0] as { message: string; code: string };
    expect(message).toContain(`http://localhost:7080/#setup=${code}`);
    expect((await call("GET", "/login")).json()).toEqual({ oidc: null, setup: true });

    expect((await call("POST", "/setup", { ...admin, code: "WRONG" })).statusCode).toBe(403);
    const short = await call("POST", "/setup", { ...admin, code, password: "short" });
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toMatch(/at least 15/);

    const done = await call("POST", "/setup", { ...admin, code });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ user: { email: admin.email, name: "Ada" }, role: "admin" });
    const cookie = String(done.headers["set-cookie"]).split(";")[0] as string;
    expect(await accounts.authenticate(cookie.split("=")[1] as string)).toMatchObject({
      role: "admin",
    });
    // Logging in works with the chosen password.
    expect(await accounts.login(admin.email, admin.password)).toEqual(expect.any(String));

    expect((await call("GET", "/login")).json()).toEqual({ oidc: null, setup: false });
    const again = await call("POST", "/setup", { ...admin, email: "eve@example.com", code });
    expect(again.statusCode).toBe(409);
  });

  it("makes only one first administrator, also at the same time", async () => {
    const { call, logged } = await start();
    const code = logged[0]?.code as string;
    const answers = await Promise.all([
      call("POST", "/setup", { ...admin, code }),
      call("POST", "/setup", { ...admin, email: "eve@example.com", code }),
    ]);
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 400]);
    expect((await accounts.list()).filter(({ role }) => role === "admin")).toHaveLength(1);
  });

  it("does not take over an account that exists", async () => {
    await accounts.add(admin.email, "Ada", "viewer");
    const { call, logged } = await start();
    const taken = await call("POST", "/setup", { ...admin, code: logged[0]?.code as string });
    expect(taken.statusCode).toBe(400);
    expect(taken.json().error).toMatch(/has an account already/);
  });

  it("is over once an administrator was made on the command line", async () => {
    const { call, logged } = await start();
    await accounts.add("root@example.com");
    expect((await call("GET", "/login")).json().setup).toBe(false);
    const late = await call("POST", "/setup", { ...admin, code: logged[0]?.code as string });
    expect(late.statusCode).toBe(409);
  });

  it("makes no code when there is an administrator", async () => {
    await accounts.add("root@example.com");
    const { call, logged } = await start();
    expect(logged).toEqual([]);
    expect((await call("GET", "/login")).json().setup).toBe(false);
    expect((await call("POST", "/setup", { ...admin, code: "X" })).statusCode).toBe(409);
  });
});
