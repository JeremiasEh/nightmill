import { Agent, createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import { Secret } from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressConfig } from "./config.js";
import { EventReader, filterAnswer, readRequest, toolAllowed } from "./mcp.js";
import { Policies } from "./policies.js";
import { EgressProxy } from "./proxy.js";
import { Registry } from "./registry.js";

type Json = Record<string, unknown>;
const about = { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" };

describe("MCP messages", () => {
  it("matches tools by name", () => {
    expect(toolAllowed("get_issue", ["get_*"])).toBe(true);
    expect(toolAllowed("a.b", ["a.b"])).toBe(true);
    expect(toolAllowed("aXb", ["a.b"])).toBe(false);
    expect(toolAllowed("delete_get_issue", ["get_*"])).toBe(false);
    expect(toolAllowed("get_x\nforged", ["*"])).toBe(false);
    expect(toolAllowed(undefined, ["*"])).toBe(false);
  });

  it("reads only what it can check", () => {
    const read = (message: Json) => readRequest(JSON.stringify({ jsonrpc: "2.0", ...message }));
    const call = { name: "get", arguments: { a: 1 }, _meta: { progressToken: 1 }, task: {} };
    expect(read({ id: 1, method: "tools/call", params: call, extra: 1 })).toEqual({
      type: "call",
      id: 1,
      tool: "get",
      args: { a: 1 },
      message: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get", arguments: { a: 1 }, _meta: { progressToken: 1 } },
      },
    });
    expect(
      read({ id: "i", method: "initialize", params: { capabilities: { sampling: {} } } }),
    ).toMatchObject({ message: { params: { capabilities: {} } } });
    expect(read({ id: 1, method: "resources/read" })).toMatchObject({ type: "unsupported" });
    // A call without an id would be one that nobody hears about.
    expect(read({ method: "tools/call", params: call })).toEqual({ type: "ignore" });
    expect(read({ id: 1, result: {} })).toEqual({ type: "ignore" });
    expect(() => readRequest("[]")).toThrow("one message");
    expect(() => readRequest("{}")).toThrow("JSON-RPC");
    expect(() => read({ id: null, method: "ping" })).toThrow("id");
    expect(() => read({ id: 1, method: "tools/call", params: { name: "a b" } })).toThrow("name");
  });

  it("passes on answers, but no questions of the server", () => {
    const asked = { id: 1, method: "tools/call" };
    const filter = (message: Json) => filterAnswer({ jsonrpc: "2.0", ...message }, asked, ["*"]);
    expect(filter({ id: 1, result: { content: [] } })).toBeDefined();
    expect(filter({ id: 1, error: { code: 1, message: "x" } })).toBeDefined();
    expect(filter({ method: "notifications/progress" })).toBeDefined();
    expect(filter({ id: 2, result: {} })).toBeUndefined();
    expect(filter({ id: 1, method: "sampling/createMessage" })).toBeUndefined();
    expect(filter({ method: "notifications/elicitation/complete" })).toBeUndefined();
  });

  it("reads events however they are cut", () => {
    const text = 'id: 1\r\ndata: {"a":"ä"}\r\n\r\n: ping\n\ndata:x\ndata: y\n\ndata: rest';
    const bytes = Buffer.from(text);
    const reader = new EventReader(100);
    const events = [...bytes].flatMap((byte) => reader.write(Buffer.from([byte])));
    expect(events).toEqual(['{"a":"ä"}', "x\ny"]);
    expect(() => reader.write(Buffer.alloc(101, "a"))).toThrow("too large");
  });
});

describe("MCP through the proxy", () => {
  const RUN = "127.0.0.2";
  const OTHER = "127.0.0.3";
  let server: Server;
  let proxy: EgressProxy;
  let registry: Registry;
  let port: number;
  let logs: Json[];
  let seen: { method: string; headers: IncomingHttpHeaders; message: Json | undefined }[];
  /** How the server behaves. */
  let events: boolean;
  let status: number;

  const listen = (target: Server) =>
    new Promise<number>((resolve) => {
      target.listen(0, "127.0.0.1", () => resolve((target.address() as { port: number }).port));
    });

  beforeEach(async () => {
    seen = [];
    logs = [];
    events = false;
    status = 200;
    server = createServer(async (incoming, response) => {
      let text = "";
      for await (const chunk of incoming) text += chunk;
      const message = text === "" ? undefined : (JSON.parse(text) as Json);
      seen.push({ method: incoming.method ?? "", headers: incoming.headers, message });
      if (status !== 200) {
        response.writeHead(status, { "www-authenticate": "Bearer" }).end("secret details");
        return;
      }
      if (message?.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const results: Record<string, Json> = {
        initialize: { protocolVersion: "x", capabilities: { tools: {}, resources: {} } },
        "tools/list": { tools: [{ name: "get_issue" }, { name: "delete_issue" }] },
        "tools/call": { content: [{ type: "text", text: "done" }] },
      };
      const answer = { jsonrpc: "2.0", id: message.id, result: results[String(message.method)] };
      const headers = { "mcp-session-id": `s${seen.length}` };
      if (!events) {
        response.writeHead(200, { ...headers, "content-type": "application/json" });
        response.end(JSON.stringify(answer));
        return;
      }
      response.writeHead(200, { ...headers, "content-type": "text/event-stream" });
      const question = { jsonrpc: "2.0", id: message.id, method: "sampling/createMessage" };
      response.write(`id: 1\ndata:\n\ndata: ${JSON.stringify(question)}\n\n`);
      response.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
    });
    const url = `http://127.0.0.1:${await listen(server)}/mcp?tenant=1`;
    registry = new Registry();
    const none = { hosts: [], models: [], about };
    registry.register({ runId: "r1", address: RUN, mcp: ["issues"], ...none });
    registry.register({ runId: "r2", address: OTHER, mcp: ["issues"], ...none });
    const log = (message: string, fields?: Json) => logs.push({ message, ...fields });
    const headers = async () => ({ authorization: new Secret("Bearer real-token") });
    proxy = new EgressProxy({
      registry,
      providers: new Map(),
      mcp: new Map([
        ["issues", { url, tools: ["get_*", "create_*"], headers }],
        ["crm", { url, tools: ["*"], headers }],
      ]),
      policies: new Policies(
        `@reason("Only our own project")
         forbid (principal, action == Action::"callTool", resource in Server::"issues")
         unless { context.arguments has project && context.arguments.project == principal.project };`,
      ),
      logger: { debug() {}, info: log, warn: log, error: log },
    });
    port = await proxy.listen(0);
  });

  afterEach(async () => {
    await proxy.close();
    server.closeAllConnections();
    server.close();
  });

  const send = (
    message: Json | string | undefined,
    { from = RUN, path = "/mcp/issues", method = "POST", headers = {} } = {},
  ) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>(
      (resolve, reject) => {
        const all = { "content-type": "application/json", authorization: "Bearer own", ...headers };
        const options = { host: from, port, path, method, headers: all, agent: new Agent() };
        const outgoing = request(options, async (response) => {
          let text = "";
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text });
        });
        outgoing.on("error", reject);
        outgoing.end(typeof message === "object" ? JSON.stringify(message) : message);
      },
    );
  const rpc = (method: string, params: Json = {}) => ({ jsonrpc: "2.0", id: 7, method, params });
  const call = (name: string, args: Json) => rpc("tools/call", { name, arguments: args });

  it("adds the credential, and shows only what a run may use", async () => {
    const hello = await send(rpc("initialize", { capabilities: { roots: {} } }));
    expect(JSON.parse(hello.text).result.capabilities).toEqual({ tools: {} });
    const session = { "mcp-session-id": hello.headers["mcp-session-id"] as string };
    expect(session).toEqual({ "mcp-session-id": "s1" });

    const list = await send(rpc("tools/list"), { headers: { ...session, cookie: "a=b" } });
    expect(JSON.parse(list.text).result.tools).toEqual([{ name: "get_issue" }]);
    expect(seen[1]?.headers).toMatchObject({ authorization: "Bearer real-token", ...session });
    expect(seen[1]?.headers.cookie).toBeUndefined();
    expect(JSON.stringify(logs)).not.toContain("real-token");

    // Nobody else's session, and no other server.
    expect(await send(rpc("ping"), { from: OTHER, headers: session })).toMatchObject({
      status: 404,
    });
    expect(await send(rpc("ping"), { path: "/mcp/crm" })).toMatchObject({ status: 403 });
    expect(await send(rpc("ping"), { path: "/mcp/issues/../crm" })).toMatchObject({ status: 404 });
    expect(await send(undefined, { method: "GET" })).toMatchObject({ status: 405 });
    expect(seen).toHaveLength(2);
    expect(await send(undefined, { method: "DELETE", headers: session })).toMatchObject({
      status: 202,
    });
    expect(seen[2]?.method).toBe("DELETE");
  });

  it("checks each call, and tells the agent why it was refused", async () => {
    const good = await send(call("get_issue", { project: "shop" }));
    expect(JSON.parse(good.text).result.content[0].text).toBe("done");
    for (const [message, reason] of [
      [call("delete_issue", { project: "shop" }), "the tool delete_issue is not allowed"],
      [call("get_issue", { project: "other" }), "Only our own project (policy 1)"],
      [call("get_issue", {}), "Only our own project (policy 1)"],
    ] as const) {
      const { status, text } = await send(message);
      expect(status).toBe(200);
      expect(JSON.parse(text)).toMatchObject({
        id: 7,
        result: { isError: true, content: [{ text: `nightmill egress: ${reason}` }] },
      });
    }
    // The server gets what was checked, not what the run wrote.
    const twice =
      '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_issue","arguments":{"project":"other","project":"shop"}}}';
    await send(twice);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.message).toEqual(call("get_issue", { project: "shop" }));

    const unknown = await send(rpc("resources/list"));
    expect(JSON.parse(unknown.text).error.code).toBe(-32601);
    expect(await send("[]")).toMatchObject({ status: 400 });
    expect(await send({ jsonrpc: "2.0", id: 1, result: {} })).toMatchObject({ status: 202 });
    expect(seen).toHaveLength(2);
    expect(registry.unregister("r1")).toMatchObject({ requests: 8, denied: 4 });
    expect(logs).toContainEqual(
      expect.objectContaining({ kind: "mcp", target: "issues delete_issue", decision: "denied" }),
    );
  });

  it("reads streams, and keeps the server's questions out", async () => {
    events = true;
    const list = await send(rpc("tools/list"));
    expect(list.headers["content-type"]).toBe("text/event-stream");
    expect(list.text).toBe(
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"tools":[{"name":"get_issue"}]}}\n\n',
    );
  });

  it("does not pass on errors as they are", async () => {
    status = 401;
    const refused = await send(rpc("tools/list"));
    expect(refused.status).toBe(502);
    expect(refused.headers["www-authenticate"]).toBeUndefined();
    expect(refused.text).toBe("nightmill egress: the MCP server issues answers with status 401\n");
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    const gone = await send(rpc("tools/list"));
    expect(gone.text).toContain("cannot be reached");
  });

  it("wants a safe configuration", () => {
    const problems = (mcp: Json) =>
      EgressConfig.safeParse({ mcp: { issues: mcp } }).error?.issues.map(({ message }) => message);
    const url = "https://mcp.example.com/mcp";
    expect(problems({ url, tools: ["get_*"], credential: { header: "X-Key" } })).toBeUndefined();
    expect(problems({ url })).toHaveLength(1);
    expect(problems({ url: "http://mcp:8000/", tools: ["*"] })).toEqual([
      expect.stringContaining("use https"),
    ]);
    expect(problems({ url: "http://mcp:8000/", tools: ["*"], allowHttp: true })).toBeUndefined();
    expect(problems({ url: "https://u:p@x.com/", tools: ["*"] })).toHaveLength(1);
  });
});
