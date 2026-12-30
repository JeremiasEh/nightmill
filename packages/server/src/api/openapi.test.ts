import { readFile, writeFile } from "node:fs/promises";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { openApiPath } from "./openapi.js";
import { createApi, ROUTE_DOCS, TOKEN_ROUTES } from "./server.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const HOST = "localhost:7080";
const REFERENCE = new URL("../../../../docs/openapi.json", import.meta.url);
const API_DOCS = new URL("../../../../docs/api.md", import.meta.url);

type Operation = {
  operationId: string;
  summary: string;
  "x-nightmill-role": string | null;
  "x-nightmill-token": boolean;
  security: unknown[];
  requestBody?: { content: Record<string, { schema: Record<string, unknown> }> };
  parameters?: { name: string; in: string; required: boolean }[];
};
type Spec = {
  openapi: string;
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
};

const operations = (spec: Spec) =>
  Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      key: `${method.toUpperCase()} ${path}`,
      ...operation,
    })),
  );

describe.skipIf(!databaseUrl)("the API reference", () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  let spec: Spec;
  let cookie = "";

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    await db.pool.query("insert into organizations (slug, name) values ('default', 'default')");
    const accounts = new Accounts(db.pool);
    const password = await accounts.add("jo@example.com", "Jo");
    // Every part that adds routes, so that all are there; none is called.
    const unused = {} as never;
    app = await createApi({
      pool: db.pool,
      store: unused,
      accounts,
      logs: unused,
      agent: async () => undefined,
      approvers: {},
      isConfigured: () => false,
      startEval: unused,
      readChanges: unused,
      compliance: unused,
      emergency: unused,
      notifications: unused,
      tasks: async () => [],
      budgetOf: () => undefined,
      publicUrl: `http://${HOST}`,
      logger: silent,
      webhook: async () => false,
      sentrySecret: async () => undefined,
      oidc: { name: "SSO" } as never,
      settings: unused,
      secrets: unused,
      projectSetup: unused,
      modelAccess: {
        status: unused,
        models: unused,
        setProvider: unused,
        removeProvider: unused,
      } as never,
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/session",
      headers: { host: HOST },
      payload: { email: "jo@example.com", password },
    });
    cookie = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { host: HOST, cookie },
    });
    expect(response.statusCode).toBe(200);
    spec = response.json();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it("describes every route, and only those there are", () => {
    const registered = operations(spec).map(({ key }) => key);
    const documented = Object.keys(ROUTE_DOCS).map((key) => {
      const [method, url] = key.split(" ") as [string, string];
      return `${method} ${openApiPath(url)}`;
    });
    expect(registered.toSorted()).toEqual(documented.toSorted());
    for (const operation of operations(spec)) {
      expect(operation.summary, operation.key).not.toBe("");
    }
    const ids = operations(spec).map(({ operationId }) => operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const key of TOKEN_ROUTES) {
      const [method, url] = key.split(" ") as [string, string];
      expect(registered, key).toContain(`${method} ${openApiPath(url)}`);
    }
  });

  it("says what each route takes, who may call it, and whether a token reaches it", () => {
    const byKey = Object.fromEntries(operations(spec).map((each) => [each.key, each]));
    const settings = byKey["PUT /api/v1/settings"];
    expect(settings?.["x-nightmill-role"]).toBe("admin");
    expect(settings?.["x-nightmill-token"]).toBe(false);
    expect(settings?.security).toEqual([{ session: [] }]);
    const body = settings?.requestBody?.content["application/json"]?.schema;
    expect(body).toMatchObject({ type: "object", required: ["base", "settings"] });

    const decision = byKey["POST /api/v1/tickets/{id}/decision"];
    expect(decision?.["x-nightmill-role"]).toBe("reviewer");
    expect(decision?.["x-nightmill-token"]).toBe(true);
    expect(decision?.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" } },
    ]);

    const tickets = byKey["GET /api/v1/tickets"];
    expect(tickets?.parameters?.map(({ name, in: where }) => `${where} ${name}`)).toEqual([
      "query project",
      "query status",
      "query limit",
      "query after",
    ]);
    expect(byKey["GET /api/v1/health"]?.security).toEqual([]);
    expect(byKey["POST /api/v1/hooks/{scm}"]?.requestBody?.content).toHaveProperty("*/*");
  });

  it("is only for those signed in", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(401);
  });

  it("is in the repository as docs/openapi.json, as this version makes it", async () => {
    const reference = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { host: HOST, cookie },
    });
    // The same for every instance: a server and version of none.
    const general = {
      ...reference.json(),
      info: { ...reference.json().info, version: "unreleased" },
      servers: [{ url: "https://nightmill.example.com" }],
    };
    general.components.securitySchemes.session.name = "__Host-nightmill";
    const text = `${JSON.stringify(general, null, 2)}\n`;
    if (process.env.NIGHTMILL_WRITE_OPENAPI === "1") await writeFile(REFERENCE, text);
    // Compared as JSON: the formatter may lay it out differently.
    const stored = await readFile(REFERENCE, "utf8").catch(() => "null");
    expect(
      JSON.parse(stored),
      "docs/openapi.json is out of date: run NIGHTMILL_WRITE_OPENAPI=1 pnpm exec vitest run packages/server/src/api/openapi.test.ts",
    ).toEqual(general);
  });

  it("lists every route in docs/api.md", async () => {
    const text = await readFile(API_DOCS, "utf8");
    const listed = new Set(
      [...text.matchAll(/^\|\s*(GET|POST|PUT|DELETE)\s*\|\s*`([^`]+)`/gm)].map(
        ([, method, path]) =>
          `${method} /api/v1${(path ?? "").replace(/\{(\w+)\}/g, ":$1").replace("<scm>", ":scm")}`,
      ),
    );
    // The table says that a project group has the policies' routes, under its own path.
    const missing = Object.keys(ROUTE_DOCS)
      .map((key) => key.replace("/policies/groups/:group/", "/policies/"))
      .filter((key) => !listed.has(key));
    expect(missing).toEqual([]);
  });
});
