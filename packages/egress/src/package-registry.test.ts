import {
  Agent,
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  request,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@nightmill/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EgressConfig } from "./config.js";
import { customAddressAllowed } from "./managed-providers.js";
import { rewritable, rewriteAddresses, rewriteLocation } from "./package-registry.js";
import { EgressProxy } from "./proxy.js";
import { Registry } from "./registry.js";

const ABOUT = { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" };
const RUN = "127.0.0.2";
const LOCAL = "http://nightmill-egress:3128/registry/npm";

function call(port: number, path: string, method = "GET", headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const outgoing = request(
        { host: RUN, port, path, method, headers, agent: new Agent() },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
          });
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    },
  );
}

describe("package registries: addresses", () => {
  it("points the registry's own addresses at the proxy, and nothing else", () => {
    const base = "https://npm.acme.test/repo";
    expect(
      rewriteAddresses(
        '{"dist":{"tarball":"https://npm.acme.test/repo/left-pad/-/left-pad-1.0.0.tgz"},"other":"https://npm.acme.test/else","escaped":"https:\\/\\/npm.acme.test\\/repo\\/x.tgz"}',
        base,
        LOCAL,
      ),
    ).toBe(
      '{"dist":{"tarball":"http://nightmill-egress:3128/registry/npm/left-pad/-/left-pad-1.0.0.tgz"},"other":"https://npm.acme.test/else","escaped":"http:\\/\\/nightmill-egress:3128\\/registry\\/npm\\/x.tgz"}',
    );
    expect(rewriteLocation("https://npm.acme.test/repo/a?b=1", base, LOCAL)).toBe(`${LOCAL}/a?b=1`);
    expect(rewriteLocation("https://npm.acme.test/repository", base, LOCAL)).toBe(
      "https://npm.acme.test/repository",
    );
    expect(rewriteLocation("https://bucket.s3.test/x.tgz", base, LOCAL)).toBe(
      "https://bucket.s3.test/x.tgz",
    );
    expect(rewritable("application/json; charset=utf-8")).toBe(true);
    expect(rewritable("text/html")).toBe(true);
    expect(rewritable("application/vnd.pypi.simple.v1+json")).toBe(true);
    expect(rewritable("application/octet-stream")).toBe(false);
    expect(rewritable("application/gzip")).toBe(false);
  });

  it("are configured with https, a credential and no login in the address", () => {
    const parsed = EgressConfig.parse({
      registries: { npm: { url: "https://npm.acme.test/" } },
    });
    expect(parsed.registries.npm).toEqual({
      url: "https://npm.acme.test/",
      credential: "bearer",
      allowHttp: false,
    });
    expect(
      EgressConfig.safeParse({ registries: { npm: { url: "http://npm.acme.test/" } } }).success,
    ).toBe(false);
    expect(
      EgressConfig.safeParse({ registries: { npm: { url: "https://u:p@npm.acme.test/" } } })
        .success,
    ).toBe(false);
    expect(
      EgressConfig.safeParse({
        registries: {
          npm: { url: "http://verdaccio:4873/", allowHttp: true, credential: "basic" },
        },
      }).success,
    ).toBe(true);
  });
});

describe("package registries through the proxy", () => {
  let upstream: Server;
  let base: string;
  let seen: { method: string; path: string; headers: IncomingHttpHeaders }[];
  let proxy: EgressProxy;
  let port: number;
  let logs: Record<string, unknown>[];

  beforeAll(async () => {
    upstream = createHttpServer((incoming, response) => {
      seen.push({
        method: incoming.method ?? "",
        path: incoming.url ?? "",
        headers: incoming.headers,
      });
      const url = incoming.url ?? "";
      if (url === "/repo/left-pad") {
        response.writeHead(200, { "content-type": "application/json", etag: '"1"' });
        response.end(
          JSON.stringify({ dist: { tarball: `${base}/left-pad/-/left-pad-1.0.0.tgz` } }),
        );
        return;
      }
      if (url === "/repo/moved") {
        response.writeHead(302, { location: `${base}/left-pad` });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.from([1, 2, 3, 4]));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/repo`;
  });
  afterAll(() => upstream.close());

  beforeEach(async () => {
    seen = [];
    logs = [];
    const registry = new Registry();
    registry.register({
      runId: "run-1",
      address: RUN,
      hosts: [],
      models: [],
      mcp: [],
      registries: ["npm", "web"],
      about: ABOUT,
    });
    const headers = async () => ({ authorization: new Secret("Bearer registry-secret") });
    proxy = new EgressProxy({
      registry,
      providers: new Map(),
      packageRegistries: new Map([
        ["npm", { url: `${base}/`, headers }],
        ["other", { url: `${base}/`, headers }],
        // As one set up in the web interface: not to the proxy's own host.
        ["web", { url: `${base}/`, headers, allowAddress: customAddressAllowed }],
      ]),
      logger: {
        debug() {},
        info: (message, fields) => logs.push({ message, ...fields }),
        warn: (message, fields) => logs.push({ message, ...fields }),
        error: (message, fields) => logs.push({ message, ...fields }),
      },
    });
    port = await proxy.listen(0);
  });
  afterEach(() => proxy.close());

  it("reads with the registry's credential, and points its addresses at the proxy", async () => {
    const answer = await call(port, "/registry/npm/left-pad", "GET", {
      authorization: "Bearer the-run-s-own",
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({
      dist: { tarball: `${LOCAL}/left-pad/-/left-pad-1.0.0.tgz` },
    });
    expect(answer.headers.etag).toBeUndefined();
    expect(seen[0]).toMatchObject({ method: "GET", path: "/repo/left-pad" });
    // The run's own is replaced; it never sees the registry's.
    expect(seen[0]?.headers.authorization).toBe("Bearer registry-secret");
    expect(answer.body).not.toContain("registry-secret");

    const tarball = await call(port, "/registry/npm/left-pad/-/left-pad-1.0.0.tgz?x=1");
    expect(tarball.status).toBe(200);
    expect(seen[1]?.path).toBe("/repo/left-pad/-/left-pad-1.0.0.tgz?x=1");
    expect(Buffer.from(tarball.body, "binary").length).toBe(4);

    const moved = await call(port, "/registry/npm/moved");
    expect(moved.status).toBe(302);
    expect(moved.headers.location).toBe(`${LOCAL}/left-pad`);
    expect(JSON.stringify(logs)).not.toContain("registry-secret");
  });

  it("only reads, only registries of the run, and no dot segments", async () => {
    for (const method of ["PUT", "POST", "DELETE"]) {
      expect((await call(port, "/registry/npm/left-pad", method)).status).toBe(405);
    }
    expect((await call(port, "/registry/other/left-pad")).status).toBe(403);
    expect((await call(port, "/registry/nope/left-pad")).status).toBe(403);
    expect((await call(port, "/registry/npm/a/../../etc")).status).toBe(400);
    expect((await call(port, "/registry/npm/a/%2e%2e/b")).status).toBe(400);
    // The URL parser takes backslashes for slashes: still not outside the registry.
    expect((await call(port, "/registry/npm/a\\..\\..\\other")).status).toBe(400);
    expect((await call(port, "/registry/npm/a%5c..%5c..%5cother")).status).toBe(400);
    expect((await call(port, "/registry/npm/a%2F..%2Fother")).status).toBe(400);
    // npm asks for scoped packages so.
    expect((await call(port, "/registry/npm/@acme%2fui")).status).toBe(200);
    expect((await call(port, "/registry/npm/left-pad", "HEAD")).status).toBe(200);
    expect(seen.map(({ method }) => method)).toEqual(
      seen.length === 2 ? ["GET", "HEAD"] : ["HEAD"],
    );
    expect(seen.every(({ path }) => path.startsWith("/repo/"))).toBe(true);
  });

  it("keeps one set up in the web interface away from addresses it may not reach", async () => {
    const answer = await call(port, "/registry/web/left-pad");
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("may not reach");
    expect(seen).toEqual([]);
  });
});
