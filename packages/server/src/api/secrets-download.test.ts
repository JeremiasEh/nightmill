import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSecrets } from "../instance/secrets-export.js";
import { Accounts } from "./accounts.js";
import { readAudit } from "./audit.js";
import { createApi } from "./server.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const HOST = "localhost:7080";
const PASSPHRASE = "a long sentence nobody guesses";
const files = [{ name: "secrets_key", content: Buffer.from(`${"cd".repeat(32)}\n`) }];

describe.skipIf(!databaseUrl)("downloading the secrets", () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  const cookies: Record<string, string> = {};
  const passwords: Record<string, string> = {};

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    await db.pool.query("insert into organizations (slug, name) values ('default', 'default')");
    const accounts = new Accounts(db.pool);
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
      secretFiles: async () => files,
    });
    for (const [who, role] of [
      ["admin", "admin"],
      ["dev", "developer"],
    ] as const) {
      const email = `${who}@example.com`;
      passwords[who] = await accounts.add(email, who, role);
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/session",
        headers: { host: HOST },
        payload: { email, password: passwords[who] },
      });
      cookies[who] = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  const download = (who: string, payload: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/v1/setup/backups/secrets",
      headers: { host: HOST, cookie: cookies[who] ?? "" },
      payload: payload as Record<string, unknown>,
    });

  it("is only for administrators who give their password again", async () => {
    expect(
      (await download("dev", { password: passwords.dev, passphrase: PASSPHRASE })).statusCode,
    ).toBe(403);
    const wrong = await download("admin", { password: "not it", passphrase: PASSPHRASE });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toBe("the password is wrong");
    const short = await download("admin", { password: passwords.admin, passphrase: "short" });
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toBe("use a passphrase of at least 16 characters");
    const same = await download("admin", {
      password: passwords.admin,
      passphrase: passwords.admin,
    });
    expect(same.json().error).toBe("choose a passphrase other than your password");
  });

  it("gives a file that opens with the passphrase, and logs who took it", async () => {
    const response = await download("admin", {
      password: passwords.admin,
      passphrase: PASSPHRASE,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toMatch(
      /^attachment; filename="nightmill-secrets-\d{8}-\d{4}\.json"$/,
    );
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).not.toContain("cdcd");
    expect((await openSecrets(response.body, PASSPHRASE)).files).toEqual(files);

    const { events } = await readAudit(db.pool, { limit: 5 });
    expect(events[0]).toMatchObject({
      actor: "admin@example.com",
      action: "secrets.downloaded",
      details: { names: ["secrets_key"] },
    });
  });
});
