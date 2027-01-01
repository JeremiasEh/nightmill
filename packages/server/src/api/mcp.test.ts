import { describe, expect, it } from "vitest";
import { answerMcp, type CallApi } from "./mcp.js";

const ticket = (project: string, externalId: string, extra = {}) => ({
  id: `${project}-${externalId}`,
  project,
  externalId,
  title: "T",
  status: "waiting",
  stage: "implement",
  phase: "gate",
  attempt: 1,
  runs: [],
  ...extra,
});

function fakeApi(tickets: ReturnType<typeof ticket>[]) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const call: CallApi = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith("/tickets?")) {
      const project = new URLSearchParams(path.slice("/tickets?".length)).get("project");
      const shown = tickets.filter((each) => project === null || each.project === project);
      return { status: 200, body: { tickets: shown } };
    }
    const found = tickets.find((each) => path === `/tickets/${each.id}`);
    if (found) return { status: 200, body: found };
    if (path.endsWith("/decision")) return { status: 403, body: { error: "only ada decides" } };
    return { status: 404, body: { error: "not found" } };
  };
  return { call, calls };
}

const tool = (call: CallApi, name: string, args: unknown) =>
  answerMcp(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
    call,
    "1.0.0",
  );

describe("nightmill's MCP server", () => {
  it("answers notifications with nothing, and unknown methods and tools with errors", async () => {
    const { call } = fakeApi([]);
    expect(
      await answerMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, call, "1"),
    ).toBeUndefined();
    expect(await answerMcp([{ jsonrpc: "2.0", id: 1, method: "ping" }], call, "1")).toMatchObject({
      error: { code: -32600 },
    });
    expect(
      await answerMcp({ jsonrpc: "2.0", id: 1, method: "resources/list" }, call, "1"),
    ).toMatchObject({
      error: { code: -32601 },
    });
    expect(await tool(call, "nope", {})).toMatchObject({ error: { code: -32602 } });
    expect(await tool(call, "whoami", [])).toMatchObject({ error: { code: -32602 } });
    const init = await answerMcp(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      call,
      "1",
    );
    // A version it does not know gets the newest it speaks.
    expect(init).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
  });

  it("finds tickets as the command line does, and says when a key is in two projects", async () => {
    const { call, calls } = fakeApi([
      ticket("shop", "42"),
      ticket("blog", "42"),
      ticket("shop", "7"),
    ]);
    const both = await tool(call, "get_ticket", { ticket: "42" });
    expect(both).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(both)).toContain("shop/42, blog/42");
    const one = await tool(call, "get_ticket", { ticket: "blog/42" });
    expect(one).toMatchObject({ result: { isError: false } });
    expect(calls.at(-2)?.path).toBe("/tickets?status=all&limit=500&project=blog");
  });

  it("passes the API's refusal on to the assistant, as a tool error", async () => {
    const { call } = fakeApi([ticket("shop", "7")]);
    const refused = await tool(call, "approve", { ticket: "shop/7" });
    expect(refused).toMatchObject({
      result: { isError: true, content: [{ type: "text", text: "only ada decides" }] },
    });
    const asks = await tool(call, "answer", { ticket: "shop/7", answers: ["yes"] });
    expect(JSON.stringify(asks)).toContain("asks nothing");
  });

  it("starts a follow-up through the ticket it was proposed on", async () => {
    const calls: string[] = [];
    const call: CallApi = async (method, path) => {
      calls.push(`${method} ${path}`);
      if (path === "/follow-ups") {
        return { status: 200, body: { followUps: [{ id: "f1", ticketId: "t1" }] } };
      }
      if (path === "/tickets/t1/follow-ups/f1/start") {
        return { status: 200, body: { ticket: "follow-up-1", ticketId: "t9" } };
      }
      return { status: 204, body: undefined };
    };
    expect(await tool(call, "start_follow_up", { id: "f1" })).toMatchObject({
      result: { isError: false },
    });
    expect(calls.at(-1)).toBe("POST /tickets/t1/follow-ups/f1/start");
    await tool(call, "start_follow_up", { id: "f1", dismiss: true });
    expect(calls.at(-1)).toBe("POST /tickets/t1/follow-ups/f1/dismiss");
    expect(JSON.stringify(await tool(call, "start_follow_up", { id: "f2" }))).toContain(
      "no follow-up f2 is proposed",
    );
  });
});
