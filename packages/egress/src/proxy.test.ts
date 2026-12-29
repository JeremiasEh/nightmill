import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
  Agent,
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  request,
  type Server,
} from "node:http";
import { connect, createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSecrets, type Logger, type ModelProvider, Secret } from "@nightmill/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EgressAdminClient, EgressAdminError } from "./admin/client.js";
import { AdminServer } from "./admin/server.js";
import anthropic, { AnthropicSettings, anthropicProvider } from "./anthropic.js";
import { AnthropicMeter } from "./anthropic-meter.js";
import { bedrockProvider } from "./bedrock.js";
import { EgressConfig } from "./config.js";
import { isPublicAddress } from "./policy.js";
import { EgressProxy, ModelListError, withCause } from "./proxy.js";
import { Registry } from "./registry.js";

const ABOUT = { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" };
const REAL_KEY = "real-key-0123456789";
const RUN = "127.0.0.2";
const STRANGER = "127.0.0.3";

function listening(server: Server | TcpServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

/** Opens a tunnel from `from` and returns the status line and, if open, the socket. */
function tunnel(from: string, proxyPort: number, target: string) {
  return new Promise<{ status: string; body: string; socket: import("node:net").Socket }>(
    (resolve, reject) => {
      const socket = connect({ host: from, port: proxyPort });
      let received = "";
      socket.on("error", reject);
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      const onData = (chunk: Buffer) => {
        received += chunk.toString("utf8");
        const end = received.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        const status = received.split("\r\n")[0] as string;
        if (status.includes(" 200 ")) return resolve({ status, body: "", socket });
        socket.on("data", (more: Buffer) => {
          received += more.toString("utf8");
        });
        socket.on("close", () => resolve({ status, body: received.slice(end + 4), socket }));
      };
      socket.on("data", onData);
    },
  );
}

function exchange(socket: import("node:net").Socket, text: string): Promise<string> {
  return new Promise((resolve) => {
    socket.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    socket.write(text);
  });
}

function call(
  from: string,
  port: number,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const outgoing = request(
        // Own agent: never a proxy from the environment.
        { host: from, port, path, method: body ? "POST" : "GET", headers, agent: new Agent() },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
          });
          response.on("error", reject);
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    },
  );
}

describe("EgressProxy", () => {
  let echo: TcpServer;
  let echoPort: number;
  let upstream: Server;
  let upstreamPort: number;
  let seen: { path: string; headers: IncomingHttpHeaders; body: string }[];
  let registry: Registry;
  let proxy: EgressProxy;
  let proxyPort: number;
  let logs: Record<string, unknown>[];
  let failCredential: boolean;

  beforeAll(async () => {
    echo = createTcpServer((socket) => socket.pipe(socket));
    echoPort = await listening(echo);
    upstream = createHttpServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        seen.push({ path: request.url ?? "", headers: request.headers, body });
        if (request.url?.startsWith("/base/v1/models")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            '{"data":[{"id":"m-2"},{"id":"m-1"},{"id":"m-1"},{"id":"has space"},{"x":1}]}',
          );
          return;
        }
        if (body === "hang") {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(
            'data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":7,"output_tokens":1}}}\n\n',
          );
          return;
        }
        if (body === "count") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end('{"model":"m","usage":{"input_tokens":10,"output_tokens":20}}');
          return;
        }
        response.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b" });
        response.end('{"ok":true}');
      });
    });
    upstreamPort = await listening(upstream);
  });

  afterAll(() => {
    echo.close();
    upstream.close();
  });

  beforeEach(async () => {
    seen = [];
    logs = [];
    failCredential = false;
    registry = new Registry();
    registry.register({
      runId: "run-1",
      address: RUN,
      hosts: ["allowed.test", "*.wild.test", "private.test", "missing.test"],
      models: ["fake", "signed", "astray", "guarded", "named", "trusted", "byname"],
      mcp: [],
      about: ABOUT,
    });
    const provider: ModelProvider = {
      provider: "fake",
      upstream: `http://127.0.0.1:${upstreamPort}/base/`,
      credential: async () => {
        if (failCredential) throw new Error("no file");
        return { type: "api-key", key: new Secret(REAL_KEY) };
      },
      authHeaders: (credential) =>
        credential.type === "api-key" ? { "X-Api-Key": credential.key } : {},
      meter: (contentType) => new AnthropicMeter(contentType),
      models: { path: "/v1/models?limit=1000", headers: { "x-version": "1" } },
    };
    const logger: Logger = {
      debug() {},
      info: (message, fields) => logs.push({ message, ...fields }),
      warn: (message, fields) => logs.push({ message, ...fields }),
      error: (message, fields) => logs.push({ message, ...fields }),
    };
    const addresses: Record<string, string[]> = {
      "allowed.test": ["10.0.0.1", "127.0.0.1"],
      "a.wild.test": ["127.0.0.1"],
      "private.test": ["169.254.169.254"],
    };
    proxy = new EgressProxy({
      registry,
      // `second` has credentials, but the run may not use it.
      providers: new Map([
        ["fake", provider],
        ["second", { ...provider, provider: "second" }],
        [
          "signed",
          bedrockProvider({
            provider: "signed",
            region: "eu-central-1",
            upstream: `http://127.0.0.1:${upstreamPort}/base`,
            credential: async () => ({
              type: "aws",
              accessKeyId: new Secret("AKIDEXAMPLE"),
              secretAccessKey: new Secret(REAL_KEY),
            }),
          }),
        ],
        // Set up in the web interface: where it may connect is checked.
        ["guarded", { ...provider, provider: "guarded", allowAddress: () => false }],
        [
          "named",
          {
            ...provider,
            provider: "named",
            upstream: `http://localhost:${upstreamPort}/base/`,
            allowAddress: (address: string) => address !== "127.0.0.1" && address !== "::1",
          },
        ],
        ["trusted", { ...provider, provider: "trusted", allowAddress: () => true }],
        [
          "byname",
          {
            ...provider,
            provider: "byname",
            upstream: `http://localhost:${upstreamPort}/base/`,
            allowAddress: () => true,
          },
        ],
        [
          "astray",
          {
            ...provider,
            provider: "astray",
            prepare: (request) => ({ ...request, url: new URL("http://elsewhere.test/") }),
          },
        ],
      ]),
      logger,
      ports: [echoPort],
      maxConnectionsPerRun: 4,
      lookup: async (host) => {
        const found = addresses[host];
        if (found === undefined) throw new Error("ENOTFOUND");
        return found;
      },
      // The test upstreams live on loopback; everything else follows the real rule.
      addressAllowed: (address) => address === "127.0.0.1" || isPublicAddress(address),
    });
    proxyPort = await proxy.listen(0);
  });

  afterEach(() => proxy.close());

  describe("tunnels", () => {
    it("opens a tunnel to an allowed host, skipping blocked addresses", async () => {
      const { status, socket } = await tunnel(RUN, proxyPort, `allowed.test:${echoPort}`);
      expect(status).toBe("HTTP/1.1 200 Connection Established");
      expect(await exchange(socket, "ping")).toBe("ping");
      socket.destroy();
    });

    it("matches one subdomain level of a wildcard", async () => {
      const { status, socket } = await tunnel(RUN, proxyPort, `a.wild.test:${echoPort}`);
      expect(status).toContain(" 200 ");
      socket.destroy();
    });

    it.each([
      ["a host off the allowlist", "other.test", "403", "not on the run's allowlist"],
      ["a name that resolves to private addresses", "private.test", "403", "blocked addresses"],
      ["an IP address", "127.0.0.1", "400", "expected"],
      ["two levels below a wildcard", "a.b.wild.test", "403", "allowlist"],
      ["a name that does not resolve", "missing.test", "502", "cannot resolve"],
    ])("refuses %s", async (_, host, code, reason) => {
      const { status, body } = await tunnel(RUN, proxyPort, `${host}:${echoPort}`);
      expect(status).toContain(` ${code} `);
      expect(body).toContain(reason);
    });

    it("refuses ports other than the allowed ones", async () => {
      const { status, body } = await tunnel(RUN, proxyPort, "allowed.test:22");
      expect(status).toContain(" 403 ");
      expect(body).toContain("port 22");
    });

    it("refuses connections from addresses of no run", async () => {
      const { status, body } = await tunnel(STRANGER, proxyPort, `allowed.test:${echoPort}`);
      expect(status).toContain(" 403 ");
      expect(body).toContain("unknown source");
    });

    it("closes a run's tunnels when it is unregistered", async () => {
      const { socket } = await tunnel(RUN, proxyPort, `allowed.test:${echoPort}`);
      const closed = new Promise((resolve) => socket.once("close", resolve));
      const summary = registry.unregister("run-1");
      await closed;
      expect(summary).toMatchObject({ requests: 1, denied: 0 });
    });

    it("limits the connections of a run", async () => {
      const open = [];
      for (let i = 0; i < 2; i++) {
        open.push((await tunnel(RUN, proxyPort, `allowed.test:${echoPort}`)).socket);
      }
      const { status } = await tunnel(RUN, proxyPort, `allowed.test:${echoPort}`);
      expect(status).toContain(" 429 ");
      for (const socket of open) socket.destroy();
    });

    it("logs every decision", async () => {
      const { socket } = await tunnel(RUN, proxyPort, `allowed.test:${echoPort}`);
      await exchange(socket, "ping");
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.destroy();
      await closed;
      await tunnel(RUN, proxyPort, `other.test:${echoPort}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const egress = logs.filter((entry) => entry.message === "egress");
      expect(egress).toContainEqual(
        expect.objectContaining({
          runId: "run-1",
          kind: "tunnel",
          target: `allowed.test:${echoPort}`,
          decision: "allowed",
          address: "127.0.0.1",
          bytesSent: 4,
          bytesReceived: 4,
        }),
      );
      expect(egress).toContainEqual(
        expect.objectContaining({ target: `other.test:${echoPort}`, decision: "denied" }),
      );
    });
  });

  describe("model gateway", () => {
    it("forwards to the provider with its credential instead of the run's", async () => {
      const answer = await call(
        RUN,
        proxyPort,
        "/model/fake/v1/messages?beta=true",
        {
          "x-api-key": "nightmill-proxy-managed",
          authorization: "Bearer stolen",
          "x-goog-api-key": "nightmill-proxy-managed",
          cookie: "session=1",
          connection: "keep-alive, x-private",
          "x-private": "1",
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        '{"model":"m"}',
      );
      expect(answer.status).toBe(200);
      expect(answer.body).toBe('{"ok":true}');
      expect(answer.headers["set-cookie"]).toBeUndefined();
      const [forwarded] = seen;
      expect(forwarded?.path).toBe("/base/v1/messages?beta=true");
      expect(forwarded?.body).toBe('{"model":"m"}');
      expect(forwarded?.headers["x-api-key"]).toBe(REAL_KEY);
      expect(forwarded?.headers.authorization).toBeUndefined();
      expect(forwarded?.headers["x-goog-api-key"]).toBeUndefined();
      expect(forwarded?.headers.cookie).toBeUndefined();
      expect(forwarded?.headers["x-private"]).toBeUndefined();
      expect(forwarded?.headers["anthropic-version"]).toBe("2023-06-01");
    });

    it("counts tokens, also of an answer that is still coming in when the run ends", async () => {
      const path = "/model/fake/v1/messages";
      const headers = { "accept-encoding": "gzip, br" };
      await call(RUN, proxyPort, path, headers, "count");
      await call(RUN, proxyPort, path, headers, "count");
      expect(seen[0]?.headers["accept-encoding"]).toBe("identity");
      const cut = call(RUN, proxyPort, path, headers, "hang").catch((error: Error) => error);
      await expect.poll(() => seen.length).toBe(3);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const none = { cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 };
      expect(registry.unregister("run-1")?.usage).toEqual([
        { model: "fake/m", inputTokens: 27, outputTokens: 41, ...none },
      ]);
      expect(await cut).toBeInstanceOf(Error);
    });

    it("accepts the absolute form for its own name only", async () => {
      const own = await call(RUN, proxyPort, "http://nightmill-egress:3128/model/fake/v1/x");
      expect(own.status).toBe(200);
      expect(seen[0]?.path).toBe("/base/v1/x");
      const plain = await call(RUN, proxyPort, "http://example.com/");
      expect(plain.status).toBe(403);
      expect(plain.body).toContain("plain HTTP is not allowed");
    });

    it.each([
      ["a provider the run may not use", "/model/second/v1/x", 403],
      ["an unknown provider", "/model/other/v1/x", 403],
      ["a path outside the gateway", "/admin", 404],
      ["dot segments", "/model/fake/../../etc", 400],
      ["encoded dot segments", "/model/fake/%2e%2e/x", 400],
      // The URL parser takes backslashes for slashes; a server may decode the others.
      ["dot segments behind backslashes", "/model/fake/v1\\..\\..\\x", 400],
      ["dot segments behind encoded backslashes", "/model/fake/v1%5c..%5cx", 400],
      ["dot segments behind encoded slashes", "/model/fake/v1%2F..%2Fx", 400],
    ])("refuses %s", async (_, path, status) => {
      expect((await call(RUN, proxyPort, path)).status).toBe(status);
      expect(seen).toEqual([]);
    });

    it("sends what a provider prepares: the whole body, signed", async () => {
      const body = JSON.stringify({ messages: [{ role: "user", content: "é".repeat(70_000) }] });
      const answer = await call(
        RUN,
        proxyPort,
        "/model/signed/model/eu.anthropic.claude-sonnet-5-5-v1%3A0/invoke",
        { "content-type": "application/json", authorization: "Bearer placeholder" },
        body,
      );
      expect(answer.status).toBe(200);
      const [forwarded] = seen;
      expect(forwarded?.path).toBe("/base/model/eu.anthropic.claude-sonnet-5-5-v1%3A0/invoke");
      expect(forwarded?.body).toBe(body);
      expect(forwarded?.headers["content-length"]).toBe(String(Buffer.byteLength(body)));
      expect(forwarded?.headers.host).toBe(`127.0.0.1:${upstreamPort}`);
      expect(forwarded?.headers["x-amz-content-sha256"]).toBe(
        createHash("sha256").update(body).digest("hex"),
      );
      expect(forwarded?.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-central-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
      );
    });

    it("lists the models of a provider, with its credential, and keeps the list", async () => {
      expect(await proxy.models("fake")).toEqual(["m-1", "m-2"]);
      expect(seen[0]?.path).toBe("/base/v1/models?limit=1000");
      expect(seen[0]?.headers["x-api-key"]).toBe(REAL_KEY);
      expect(seen[0]?.headers["x-version"]).toBe("1");
      expect(await proxy.models("fake")).toEqual(["m-1", "m-2"]);
      expect(seen).toHaveLength(1);
      // Where it may connect is checked, as for its requests.
      await expect(proxy.models("guarded")).rejects.toMatchObject({ status: 403 });
      // And for a name, as it connects.
      await expect(proxy.models("named")).rejects.toMatchObject({ status: 502 });
      await expect(proxy.models("signed")).rejects.toMatchObject({ status: 404 });
      await expect(proxy.models("nope")).rejects.toMatchObject({ status: 404 });
      failCredential = true;
      await expect(proxy.models("trusted")).rejects.toMatchObject({ status: 502 });
    });

    it("lets a run call only the models it is allowed", async () => {
      registry.unregister("run-1");
      registry.register({
        runId: "run-1",
        address: RUN,
        hosts: [],
        models: ["fake", "signed"],
        mcp: [],
        allowedModels: [
          ["fake/claude-*", "signed/eu.anthropic.claude-sonnet-5-5-v1:0"],
          ["fake/claude-opus-*", "signed/*"],
        ],
        about: ABOUT,
      });
      const json = { "content-type": "application/json" };
      const post = (path: string, body: string) => call(RUN, proxyPort, path, json, body);
      const allowed = await post(
        "/model/fake/v1/messages",
        '{"model":"claude-opus-5-5","stream":true}',
      );
      expect(allowed.status).toBe(200);
      expect(seen[0]?.body).toBe('{"model":"claude-opus-5-5","stream":true}');
      expect(seen[0]?.headers["content-length"]).toBe(String(seen[0]?.body.length));
      // In the first list, not in the second: each list counts.
      const haiku = await post("/model/fake/v1/messages", '{"model":"claude-haiku-5-5"}');
      expect(haiku.status).toBe(403);
      expect(haiku.body).toContain("may not use the model fake/claude-haiku-5-5");
      expect((await post("/model/fake/v1/messages", '{"model":"gpt-x"}')).status).toBe(403);
      // A request that names no model, such as a batch, cannot get around it.
      const batch = await post("/model/fake/v1/messages/batches", '{"requests":[]}');
      expect(batch.status).toBe(403);
      expect(batch.body).toContain("names none");
      expect((await post("/model/fake/v1/messages", "not json")).status).toBe(403);
      // Reading costs nothing: a GET goes through.
      expect((await call(RUN, proxyPort, "/model/fake/v1/models")).status).toBe(200);
      // Bedrock names the model in the path.
      const bedrock = (model: string) => post(`/model/signed/model/${model}/invoke`, "{}");
      expect((await bedrock("eu.anthropic.claude-sonnet-5-5-v1%3A0")).status).toBe(200);
      expect((await bedrock("eu.anthropic.claude-opus-5-5-v1%3A0")).status).toBe(403);
      expect(seen).toHaveLength(3);
      expect(logs.filter((log) => log.decision === "denied").map((log) => log.target)).toContain(
        "POST /model/fake/v1/messages",
      );
    });

    it("refuses what a provider refuses, and never sends elsewhere", async () => {
      const other = await call(RUN, proxyPort, "/model/signed/foundation-models", {}, "{}");
      expect(other.status).toBe(403);
      expect(other.body).toContain("only call models of Bedrock");
      const astray = await call(RUN, proxyPort, "/model/astray/v1/x", {}, "{}");
      expect(astray.status).toBe(502);
      expect(seen).toEqual([]);
    });

    it("checks where a provider set up in the web interface connects, also after a lookup", async () => {
      const guarded = await call(RUN, proxyPort, "/model/guarded/v1/x", {}, "{}");
      expect(guarded.status).toBe(403);
      expect(guarded.body).toContain("may not reach");
      const named = await call(RUN, proxyPort, "/model/named/v1/x", {}, "{}");
      expect(named.status).toBe(502);
      expect(seen).toEqual([]);
      const trusted = await call(RUN, proxyPort, "/model/trusted/v1/x", {}, "{}");
      expect(trusted.status).toBe(200);
      // The same name, allowed: it was the check that refused.
      const byName = await call(RUN, proxyPort, "/model/byname/v1/x", {}, "{}");
      expect(byName.status).toBe(200);
      expect(seen).toHaveLength(2);
    });

    it("refuses requests from addresses of no run", async () => {
      expect((await call(STRANGER, proxyPort, "/model/fake/v1/x")).status).toBe(403);
      expect(seen).toEqual([]);
    });

    it("answers 502 when the credential is unavailable", async () => {
      failCredential = true;
      const answer = await call(RUN, proxyPort, "/model/fake/v1/x");
      expect(answer.status).toBe(502);
      expect(seen).toEqual([]);
    });

    it("never logs a credential", async () => {
      await call(RUN, proxyPort, "/model/fake/v1/x?key=1", { "x-api-key": "placeholder" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = JSON.stringify(logs);
      expect(text).toContain('"target":"GET /model/fake/v1/x"');
      expect(text).not.toContain(REAL_KEY);
      expect(text).not.toContain("key=1");
    });
  });
});

describe("AdminServer", () => {
  const token = new Secret("e".repeat(40));
  let directory: string;
  let socketPath: string;
  let registry: Registry;
  let admin: AdminServer;
  let client: EgressAdminClient;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "nightmill-egress-"));
    socketPath = join(directory, "admin.sock");
    registry = new Registry();
    admin = new AdminServer({ registry, providers: ["anthropic"], mcp: ["issues"], token });
    await admin.listen(socketPath);
    client = new EgressAdminClient(socketPath, token);
  });

  afterEach(async () => {
    await admin.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("passes on the models a provider lists, and why it cannot", async () => {
    await expect(client.models("anthropic")).rejects.toMatchObject({ status: 404 });
    await admin.close();
    admin = new AdminServer({
      registry,
      providers: ["anthropic"],
      token,
      models: async (name) => {
        if (name === "anthropic") return ["claude-opus-5-5"];
        throw new ModelListError(502, `cannot reach the model provider ${name}`);
      },
    });
    await admin.listen(socketPath);
    expect(await client.models("anthropic")).toEqual(["claude-opus-5-5"]);
    await expect(client.models("down")).rejects.toMatchObject({
      status: 502,
      reason: "cannot reach the model provider down",
    });
  });

  it("registers and unregisters runs", async () => {
    expect(await client.health()).toEqual({
      providers: ["anthropic"],
      mcp: ["issues"],
      registries: [],
    });
    await client.register("run-1", {
      address: "172.30.0.2",
      hosts: ["registry.npmjs.org"],
      models: ["anthropic"],
      mcp: ["issues"],
      about: ABOUT,
    });
    expect(registry.byAddress("172.30.0.2")?.registration.runId).toBe("run-1");
    expect(await client.unregister("run-1")).toEqual({
      requests: 0,
      denied: 0,
      bytesSent: 0,
      bytesReceived: 0,
      usage: [],
    });
    expect(await client.unregister("run-1")).toBeUndefined();
  });

  it("makes the socket usable by owner and group only", () => {
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
  });

  it("also answers on a TCP port, with the same token", async () => {
    const server = new AdminServer({ registry, providers: ["anthropic"], token });
    const port = await server.listenTcp(0, "127.0.0.1");
    try {
      const over = new EgressAdminClient({ host: "127.0.0.1", port }, token);
      expect((await over.health()).providers).toEqual(["anthropic"]);
      const wrong = new EgressAdminClient({ host: "127.0.0.1", port }, new Secret("w".repeat(40)));
      await expect(wrong.health()).rejects.toMatchObject({ status: 401 });
    } finally {
      await server.close();
    }
  });

  it("requires the token", async () => {
    const wrong = new EgressAdminClient(socketPath, new Secret("x".repeat(40)));
    await expect(wrong.health()).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    [
      "an address that is not an IP",
      { address: "proxy", hosts: [], models: [], mcp: [], about: ABOUT },
    ],
    [
      "a host pattern with a scheme",
      { address: "10.0.0.2", hosts: ["https://x.com"], models: [], mcp: [], about: ABOUT },
    ],
    [
      "a model without credentials",
      { address: "10.0.0.2", hosts: [], models: ["openai"], mcp: [], about: ABOUT },
    ],
    [
      "an unknown MCP server",
      { address: "10.0.0.2", hosts: [], models: [], mcp: ["x"], about: ABOUT },
    ],
  ])("refuses %s", async (_, registration) => {
    const error = await client.register("run-1", registration).catch((e) => e);
    expect(error).toBeInstanceOf(EgressAdminError);
    expect(error.status).toBe(400);
    expect(registry.size).toBe(0);
  });

  it("refuses a second run on the same address", async () => {
    await client.register("run-1", {
      address: "10.0.0.2",
      hosts: [],
      models: [],
      mcp: [],
      about: ABOUT,
    });
    await expect(
      client.register("run-2", {
        address: "10.0.0.2",
        hosts: [],
        models: [],
        mcp: [],
        about: ABOUT,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a malformed run id", async () => {
    await expect(
      client.register("../x", {
        address: "10.0.0.2",
        hosts: [],
        models: [],
        mcp: [],
        about: ABOUT,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("EgressProxy identifying runs by their source address", () => {
  let echo: TcpServer;
  let echoPort: number;
  let proxy: EgressProxy;
  let proxyPort: number;
  const registry = new Registry();

  beforeEach(async () => {
    echo = createTcpServer((socket) => socket.pipe(socket));
    echoPort = await listening(echo);
    registry.register({
      runId: "run-k",
      address: RUN,
      hosts: ["allowed.test"],
      models: [],
      mcp: [],
      about: ABOUT,
    });
    proxy = new EgressProxy({
      registry,
      providers: new Map(),
      identifyBy: "source",
      ports: [echoPort],
      lookup: async () => ["127.0.0.1"],
      addressAllowed: (address) => address === "127.0.0.1",
    });
    proxyPort = await proxy.listen(0);
  });

  afterEach(async () => {
    registry.unregister("run-k");
    await proxy.close();
    await new Promise((resolve) => echo.close(resolve));
  });

  /** A tunnel to the proxy at 127.0.0.1, sent from `from`. */
  const from = (source: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: proxyPort, localAddress: source });
      socket.on("error", reject);
      socket.write(`CONNECT allowed.test:${echoPort} HTTP/1.1\r\nHost: allowed.test\r\n\r\n`);
      socket.once("data", (chunk: Buffer) => {
        resolve(chunk.toString("utf8").split("\r\n")[0] as string);
        socket.destroy();
      });
    });

  it("lets a connection from the run's address through, and no other", async () => {
    expect(await from(RUN)).toContain(" 200 ");
    expect(await from(STRANGER)).toContain(" 403 ");
  });
});

describe("anthropic", () => {
  it("puts an API key into x-api-key and a subscription token into a bearer header", () => {
    const provider = anthropicProvider({
      credential: async () => ({ type: "api-key", key: new Secret("k") }),
    });
    expect(provider.upstream).toBe("https://api.anthropic.com");
    const key = provider.authHeaders({ type: "api-key", key: new Secret("sk-1") });
    expect(Object.keys(key)).toEqual(["x-api-key"]);
    expect(key["x-api-key"]?.reveal()).toBe("sk-1");
    const oauth = provider.authHeaders({ type: "oauth", accessToken: new Secret("tok") });
    expect(oauth.authorization?.reveal()).toBe("Bearer tok");
  });

  it("reads its credential from a secret file on every request", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nightmill-secrets-"));
    try {
      writeFileSync(join(directory, "anthropic_api_key"), "first\n");
      const provider = await anthropic.create(
        {},
        {
          logger: { debug() {}, info() {}, warn() {}, error() {} },
          secret: fileSecrets(directory, "anthropic"),
        },
      );
      const first = await provider.credential();
      writeFileSync(join(directory, "anthropic_api_key"), "second");
      const second = await provider.credential();
      expect(first.type === "api-key" && first.key.reveal()).toBe("first");
      expect(second.type === "api-key" && second.key.reveal()).toBe("second");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("starts without the secret, says so, and names the one it needs", async () => {
    const warnings: string[] = [];
    const provider = await anthropic.create(
      { credential: "oauth" },
      {
        logger: { debug() {}, info() {}, warn: (message) => warnings.push(message), error() {} },
        secret: fileSecrets("/nonexistent", "anthropic"),
      },
    );
    expect(provider.credentialName).toBe("oauth_token");
    expect(warnings).toEqual([expect.stringMatching(/anthropic_oauth_token is not configured/)]);
    await expect(provider.credential()).rejects.toThrow(/anthropic_oauth_token/);
  });

  it("accepts https upstreams only", () => {
    expect(() => AnthropicSettings.parse({ upstream: "http://api.anthropic.com" })).toThrow();
    expect(AnthropicSettings.parse({ upstream: "https://llm.internal" }).upstream).toBe(
      "https://llm.internal",
    );
  });
});

describe("EgressConfig", () => {
  it("has safe defaults", () => {
    const config = EgressConfig.parse({});
    expect(config).toMatchObject({
      port: 3128,
      ports: [443],
      allowSubscription: false,
      models: {},
    });
  });

  it("needs an explicit opt-in for subscription tokens", () => {
    const models = { anthropic: { credential: "oauth" } };
    expect(() => EgressConfig.parse({ models })).toThrow(/allowSubscription/);
    expect(EgressConfig.parse({ models, allowSubscription: true }).models).toEqual(models);
  });
});

describe("withCause", () => {
  it("names what made a request fail", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }),
    });
    expect(withCause(error)).toBe("fetch failed (ENOTFOUND)");
    expect(withCause(new Error("plain"))).toBe("plain");
  });
});
