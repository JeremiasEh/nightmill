import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPages } from "./pages.js";
import { createApi } from "./server.js";

describe("web interface", () => {
  let directory: string;
  let app: FastifyInstance;
  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url, headers: { host: "localhost:7080", ...headers } });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "nightmill-pages-"));
    await writeFile(join(directory, "secret.js"), "outside");
    const dist = join(directory, "dist");
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(join(dist, "index.html"), "<!doctype html>the app");
    await writeFile(join(dist, "assets", "index-abc.js"), "run()");
    app = await createApi({
      accounts: { needsAdmin: async () => false },
      pages: await readPages(dist),
      publicUrl: "http://localhost:7080",
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as never);
  });
  afterAll(async () => {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("serves the app at each of its addresses, without a login", async () => {
    for (const url of ["/", "/index.html", "/tickets/123?run=4"]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(200);
      expect(response.body).toBe("<!doctype html>the app");
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["cache-control"]).toBe("no-cache");
      const policy = response.headers["content-security-policy"];
      expect(policy).toContain("script-src 'self';");
      expect(policy).not.toContain("unsafe");
    }
  });

  it("lets browsers keep the assets, whose names change with their content", async () => {
    const response = await get("/assets/index-abc.js");
    expect(response.body).toBe("run()");
    expect(response.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(response.headers["cache-control"]).toContain("immutable");
    expect((await get("/assets/index-old.js")).statusCode).toBe(404);
  });

  it("serves nothing else from the disk", async () => {
    for (const url of ["/../secret.js", "/assets/..%2f..%2fsecret.js", "/%2e%2e/secret.js"]) {
      expect((await get(url)).body, url).not.toContain("outside");
    }
  });

  it("keeps the API closed", async () => {
    for (const url of ["/api/v1/projects", "/api/v1/nothing", "/api/"]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(401);
      expect(response.json()).toEqual({ error: "sign in first" });
    }
  });

  it("answers only at nightmill's address", async () => {
    expect((await get("/", { host: "evil.example" })).statusCode).toBe(421);
  });

  it("does without pages that were not built", async () => {
    expect(await readPages(join(directory, "missing"))).toBeUndefined();
  });
});
