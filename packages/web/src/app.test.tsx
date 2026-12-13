import type {
  LogEntry,
  RunLogView,
  RunView,
  TicketDetailView,
  TicketView,
} from "@nightmill/server/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, createAppState } from "./app.js";

type Answer = (request: { url: URL; body: unknown }) => [status: number, body?: unknown];
/** What the server answers, by `METHOD path`. */
let answers: Record<string, Answer>;

const USER = { user: { id: "u1", email: "jo@example.com", name: "Jo" } };
const AT = "2026-01-02T12:00:00.000Z";

const ticket = (fields: Partial<TicketView> = {}): TicketView => ({
  id: "t1",
  project: "shop",
  externalId: "0001-cart",
  url: null,
  title: "Add a cart",
  status: "running",
  stage: "implementation",
  phase: "running",
  attempt: 1,
  reason: null,
  costMicroUsd: 500_000,
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});
const run = (fields: Partial<RunView> = {}): RunView => ({
  id: "r1",
  stage: "implementation",
  attempt: 1,
  status: "succeeded",
  agent: "developer",
  model: "claude-opus-5-5",
  inputTokens: 1200,
  outputTokens: 300,
  costMicroUsd: 500_000,
  error: null,
  createdAt: AT,
  startedAt: AT,
  finishedAt: "2026-01-02T12:07:05.000Z",
  ...fields,
});
const detail = (fields: Partial<TicketDetailView> = {}): TicketDetailView => ({
  ...ticket(),
  change: null,
  runs: [run()],
  history: [],
  ...fields,
});
const log = (entries: LogEntry[], fields: Partial<RunLogView> = {}): RunLogView => ({
  entries,
  start: 0,
  next: 10,
  more: false,
  ended: true,
  deleted: false,
  ...fields,
});
const say = (text: string): LogEntry => ({ at: AT, kind: "message", text });

function open(address: string) {
  const state = createAppState(createMemoryHistory({ initialEntries: [address] }));
  render(<App {...state} />);
  return state;
}

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  answers = {
    "GET /session": () => [200, USER],
    "GET /projects": () => [
      200,
      {
        projects: [
          { slug: "shop", name: "Shop", repositoryUrl: null, tickets: {}, costMicroUsd: 2_000_000 },
          { slug: "blog", name: "Blog", repositoryUrl: null, tickets: {}, costMicroUsd: 1_000_000 },
        ],
      },
    ],
    "GET /tickets": () => [200, { tickets: [], more: false }],
  };
  vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
    const url = new URL(address, "http://localhost");
    const answer = answers[`${init.method} ${url.pathname.replace("/api/v1", "")}`];
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const [status, result] = answer?.({ url, body }) ?? [404, { error: "not found" }];
    return new Response(status === 204 ? null : JSON.stringify(result), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("login", () => {
  it("asks for a login, explains a failure, and then shows the page that was asked for", async () => {
    answers["GET /session"] = () => [401, { error: "log in first" }];
    answers["GET /tickets/t1"] = () => [200, detail()];
    answers["GET /runs/r1/log"] = () => [200, log([])];
    answers["POST /session"] = ({ body }) =>
      (body as { password: string }).password === "right"
        ? [200, USER]
        : [401, { error: "wrong e-mail address or password" }];
    open("/tickets/t1");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("E-mail address"), "jo@example.com");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Log in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("wrong e-mail address or password");

    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "right{Enter}");
    await screen.findByRole("heading", { name: "Add a cart" });
  });

  it("asks again when the session has ended", async () => {
    answers["GET /tickets"] = () => [401, { error: "log in first" }];
    open("/");
    await screen.findByLabelText("Password");
  });

  it("forgets everything on logout", async () => {
    answers["GET /tickets"] = ({ url }) => {
      const active = url.searchParams.get("status")?.includes("running");
      return [200, { tickets: active ? [ticket()] : [], more: false }];
    };
    answers["DELETE /session"] = () => [204];
    const { client } = open("/");
    await screen.findByText("Add a cart");
    await userEvent.click(screen.getByRole("button", { name: "Log out" }));
    await screen.findByLabelText("Password");
    const kept = client.getQueryCache().getAll();
    expect(kept.map(({ queryKey }) => queryKey)).toEqual([["session"]]);
  });

  it("says so if the server cannot be reached, instead of asking for a login", async () => {
    answers["GET /session"] = () => [403, { error: "no" }];
    open("/");
    expect((await screen.findByRole("alert")).textContent).toContain("Cannot reach nightmill");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
});

describe("board", () => {
  it("sorts tickets into columns by what they wait for", async () => {
    const tickets = [
      ticket(),
      ticket({ id: "t2", title: "Review me", status: "waiting", phase: "gate" }),
      ticket({
        id: "t3",
        title: "Stuck",
        status: "waiting",
        phase: "blocked",
        reason: "run 2 failed: timeout",
      }),
      ticket({ id: "t4", title: "Shipped", status: "done", stage: null, phase: null }),
      // Cancelled while an agent worked on it.
      ticket({ id: "t5", title: "Dropped", status: "cancelled" }),
    ];
    answers["GET /tickets"] = ({ url }) => {
      const status = url.searchParams.get("status")?.split(",") ?? [];
      return [200, { tickets: tickets.filter((t) => status.includes(t.status)), more: false }];
    };
    open("/");
    await screen.findByText("Shipped");
    await screen.findByText("Stuck");
    const cards = (name: string) =>
      within(screen.getByRole("region", { name }))
        .getAllByRole("link")
        .map((card) => card.textContent);
    expect(cards("Waiting for you")).toEqual([
      expect.stringMatching(/^Review meNeeds review/),
      expect.stringMatching(/^StuckBlockedrun 2 failed: timeout/),
    ]);
    expect(cards("In progress")).toEqual([expect.stringMatching(/^Add a cartWorking/)]);
    expect(cards("Recently finished")).toEqual([
      expect.stringMatching(/^ShippedDone/),
      expect.stringMatching(/^DroppedCancelled/),
    ]);
    expect(screen.getByText("No tickets in the queue.")).toBeTruthy();
  });

  it("shows a ticket once that finishes between two requests", async () => {
    answers["GET /tickets"] = ({ url }) => {
      const active = url.searchParams.get("status")?.includes("running");
      const now = active ? ticket() : ticket({ status: "done", stage: null, phase: null });
      return [200, { tickets: [now], more: false }];
    };
    open("/");
    await screen.findByText("Done");
    await screen.findByText("No agent is working.");
    expect(screen.getAllByText("Add a cart")).toHaveLength(1);
  });

  it("limits tickets and cost to a project, and keeps that in the address", async () => {
    const asked = new Set<string | null>();
    answers["GET /tickets"] = ({ url }) => {
      asked.add(url.searchParams.get("project"));
      return [200, { tickets: [], more: false }];
    };
    const { router } = open("/");
    await screen.findByText("$3.00 so far");
    await userEvent.selectOptions(screen.getByLabelText("Project"), "blog");
    await screen.findByText("$1.00 so far");
    expect(router.state.location.search).toEqual({ project: "blog" });
    await waitFor(() => expect([...asked]).toEqual([null, "blog"]));
  });
});

describe("ticket", () => {
  it("shows runs, history and the log of the latest run", async () => {
    answers["GET /tickets/t1"] = () => [
      200,
      detail({
        status: "waiting",
        phase: "gate",
        change: { id: "7", url: "https://example.com/pull/7", sha: "a" },
        runs: [run({ status: "failed", error: "timeout" }), run({ id: "r2", attempt: 2 })],
        history: [
          {
            id: 1,
            at: AT,
            actor: { type: "user", name: "Ada" },
            stage: "implementation",
            event: {
              type: "gate.decided",
              stage: "implementation",
              decision: "rejected",
              feedback: [{ author: "Ada", body: "Rename it", path: "a.ts", line: 3 }],
            },
          },
        ],
      }),
    ];
    answers["GET /runs/r1/log"] = () => [200, log([say("first run")])];
    answers["GET /runs/r2/log"] = () => [
      200,
      log([say("second run"), { at: AT, kind: "tool", name: "Bash", input: '{"command":"ls"}' }]),
    ];
    open("/tickets/t1");
    await screen.findByText("second run");
    expect(screen.getByText("Bash")).toBeTruthy();
    expect(screen.getByText("Ada (a.ts:3): Rename it")).toBeTruthy();
    expect(screen.getAllByText("7m 5s")).toHaveLength(2);
    const link = screen.getByRole("link", { name: "Pull request #7" });
    expect(link.getAttribute("href")).toBe("https://example.com/pull/7");

    await userEvent.click(screen.getByRole("link", { name: "implementation #1" }));
    await screen.findByText("first run");
    expect(screen.queryByText("second run")).toBeNull();
    expect(screen.getByText("timeout")).toBeTruthy();
  });

  it("does not link to anything but web addresses", async () => {
    answers["GET /tickets/t1"] = () => [200, detail({ url: "javascript:alert(1)", runs: [] })];
    open("/tickets/t1");
    await screen.findByText("0001-cart");
    expect(screen.queryByRole("link", { name: "0001-cart" })).toBeNull();
  });

  it("says when there is no such ticket", async () => {
    open("/tickets/nope");
    expect((await screen.findByRole("alert")).textContent).toBe("There is no such ticket.");
  });
});

describe("log", () => {
  const follow = (parts: Record<string, () => [number, unknown]>) => {
    const asked: string[] = [];
    answers["GET /tickets/t1"] = () => [200, detail()];
    answers["GET /runs/r1/log"] = ({ url }) => {
      const after = url.searchParams.get("after") ?? "";
      asked.push(after);
      return parts[after]?.() ?? [500, { error: `unexpected ${after}` }];
    };
    open("/tickets/t1");
    return asked;
  };

  it("reads on from where it was until the run is over", async () => {
    const asked = follow({
      0: () => [200, log([say("one")], { next: 10, more: true, ended: false })],
      10: () => [200, log([say("two")], { start: 10, next: 20, ended: false })],
      20: () => [200, log([say("three")], { start: 20, next: 30 })],
    });
    await screen.findByText("Live");
    await screen.findByText("three", {}, { timeout: 4000 });
    expect(screen.getByText("Complete")).toBeTruthy();
    expect(screen.getAllByText(/^(one|two|three)$/).map((e) => e.textContent)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(asked).toEqual(["0", "10", "20"]);
  });

  it("starts over when the log was started again", async () => {
    follow({
      0: () => [200, log([say("old")], { next: 10, more: true, ended: false })],
      10: () => [200, log([say("new")], { start: 0, next: 5 })],
    });
    await screen.findByText("new");
    expect(screen.queryByText("old")).toBeNull();
  });

  it("goes on after a failed request", async () => {
    let failed = false;
    follow({
      0: () => {
        if (failed) return [200, log([say("there it is")])];
        failed = true;
        return [500, { error: "internal error" }];
      },
    });
    await screen.findByText("internal error");
    await screen.findByText("there it is", {}, { timeout: 4000 });
    expect(screen.queryByText("internal error")).toBeNull();
  });

  it("shows the end of a long log first", async () => {
    const entries = Array.from({ length: 1200 }, (_, index) => say(`entry ${index}`));
    follow({ 0: () => [200, log(entries)] });
    await screen.findByText("entry 1199");
    expect(screen.queryByText("entry 699")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /700 hidden/ }));
    expect(screen.getByText("entry 200")).toBeTruthy();
    expect(screen.queryByText("entry 199")).toBeNull();
  });

  it("says when a log was deleted", async () => {
    follow({ 0: () => [200, log([], { next: 0, deleted: true })] });
    await screen.findByText("This log was deleted because of its age.");
  });
});
