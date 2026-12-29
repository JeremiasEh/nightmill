import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { LinearTracker } from "./linear.js";
import linear, { LinearSettings } from "./plugin.js";

const ALICE = { id: "alice", name: "Alice" };
const MALLORY = { id: "mallory", name: "Mallory" };
const BOT = { id: "nightmill-bot", name: "nightmill" };

interface FakeIssue {
  identifier: string;
  title: string;
  description?: string;
  labels: string[];
  creator?: typeof ALICE | null;
  state?: string;
  team?: string;
  history: object[];
  updatedAt?: string;
}

const labelled = (
  actor: object | null,
  createdAt = "2026-12-01T10:00:00.000Z",
  botActor?: object,
) => ({
  createdAt,
  actor,
  botActor: botActor ?? null,
  addedLabels: [{ name: "nightmill" }],
});
const edited = (actor: object, createdAt = "2026-12-02T10:00:00.000Z") => ({
  createdAt,
  actor,
  botActor: null,
  updatedDescription: true,
});

/** Linear's GraphQL API, as far as the tracker uses it: answers by operation name. */
function fakeLinear(issues: FakeIssue[]) {
  const calls: { operation: string; variables: Record<string, unknown>; authorization: string }[] =
    [];
  const comments = new Map<string, { id: string; body: string; user: object }[]>();
  let ids = 0;
  const full = (issue: FakeIssue) => ({
    id: `uuid-${issue.identifier}`,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? "",
    url: `https://linear.app/acme/issue/${issue.identifier}`,
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: issue.updatedAt ?? "2026-12-03T10:00:00.000Z",
    creator: issue.creator === undefined ? MALLORY : issue.creator,
    team: { key: issue.team ?? "ENG" },
    state: { type: issue.state ?? "unstarted" },
    labels: { nodes: issue.labels.map((name) => ({ name })) },
    history: { nodes: issue.history },
  });
  const fake = (async (_url: string | URL, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const operation = /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
    const authorization = String(
      (init?.headers as Record<string, string> | undefined)?.authorization,
    );
    calls.push({ operation, variables, authorization });
    const data = (value: unknown) => Response.json({ data: value });
    const find = () => issues.find((issue) => issue.identifier === variables.id);
    switch (operation) {
      case "Me":
        return data({ viewer: BOT });
      case "Tickets": {
        const open = issues.filter(
          (issue) =>
            !["completed", "canceled"].includes(issue.state ?? "") &&
            issue.labels.includes("nightmill"),
        );
        const start = variables.after ? Number(variables.after) : 0;
        const nodes = open.slice(start, start + 2).map(full);
        const more = start + 2 < open.length;
        return data({
          issues: {
            nodes,
            pageInfo: { hasNextPage: more, endCursor: more ? String(start + 2) : null },
          },
        });
      }
      case "Ticket": {
        const issue = find();
        return issue
          ? data({ issue: full(issue) })
          : Response.json({
              errors: [{ message: "Entity not found", extensions: { code: "ENTITY_NOT_FOUND" } }],
            });
      }
      case "Comments":
      case "Issue": {
        const issue = find();
        return data({
          issue: issue && {
            id: `uuid-${issue.identifier}`,
            state: { type: issue.state ?? "unstarted" },
            comments: { nodes: comments.get(`uuid-${issue.identifier}`) ?? [] },
          },
        });
      }
      case "States":
        return data({
          workflowStates: {
            nodes:
              variables.name === "Done"
                ? [{ id: "s-done", name: "Done", position: 4 }]
                : variables.name === "Doing"
                  ? [{ id: "s-doing", name: "Doing", position: 2 }]
                  : [],
          },
        });
      case "Started":
        return data({
          workflowStates: {
            nodes: [
              { id: "s-review", name: "In Review", position: 3 },
              { id: "s-progress", name: "In Progress", position: 2 },
            ],
          },
        });
      case "Change": {
        const input = variables.input as { issueId?: string; body?: string; stateId?: string };
        if (query.includes("commentCreate")) {
          const list = comments.get(input.issueId as string) ?? [];
          list.push({ id: `c${++ids}`, body: input.body as string, user: BOT });
          comments.set(input.issueId as string, list);
          return data({ commentCreate: { success: true } });
        }
        if (query.includes("commentUpdate")) {
          for (const list of comments.values()) {
            const comment = list.find(({ id }) => id === variables.id);
            if (comment) comment.body = input.body as string;
          }
          return data({ commentUpdate: { success: true } });
        }
        const changed = issues.find(({ identifier }) => `uuid-${identifier}` === variables.id);
        if (changed) changed.state = input.stateId === "s-done" ? "completed" : "started";
        return data({ issueUpdate: { success: true } });
      }
      default:
        return Response.json(
          { errors: [{ message: `unknown operation ${operation}` }] },
          { status: 400 },
        );
    }
  }) as typeof fetch;
  return { fake, calls, comments };
}

const warnings: unknown[] = [];
const logger = {
  debug() {},
  info() {},
  warn: (...args: unknown[]) => warnings.push(args),
  error() {},
};
const tracker = (
  issues: FakeIssue[],
  options: Partial<{ doneState: string; progressState: string | false; token: string }> = {},
) => {
  const api = fakeLinear(issues);
  return {
    ...api,
    tracker: new LinearTracker({
      team: "ENG",
      label: "nightmill",
      token: new Secret(options.token ?? "lin_api_123"),
      logger,
      fetch: api.fake,
      ...(options.doneState ? { doneState: options.doneState } : {}),
      ...(options.progressState === undefined ? {} : { progressState: options.progressState }),
    }),
  };
};

describe("Linear's issues as tickets", () => {
  it("takes open issues of the team whose label a person set, and reads every page", async () => {
    const issues: FakeIssue[] = [
      {
        identifier: "ENG-1",
        title: "Add a cart",
        description: "As a buyer…",
        labels: ["nightmill", "web"],
        history: [labelled(ALICE)],
      },
      // Created with the label: its creator set it.
      {
        identifier: "ENG-2",
        title: "Fix the footer",
        labels: ["nightmill"],
        creator: ALICE,
        history: [],
      },
      // Changed by someone else after the label was set.
      {
        identifier: "ENG-3",
        title: "Export orders",
        labels: ["nightmill"],
        history: [labelled(ALICE), edited(MALLORY)],
      },
      // Labelled by an integration.
      {
        identifier: "ENG-4",
        title: "From Slack",
        labels: ["nightmill"],
        history: [labelled(null, undefined, { name: "Slack" })],
      },
      {
        identifier: "ENG-5",
        title: "Done already",
        labels: ["nightmill"],
        state: "completed",
        history: [labelled(ALICE)],
      },
    ];
    const { tracker: linear, calls } = tracker(issues);
    const tickets = await linear.listTickets();
    expect(tickets.map(({ externalId }) => externalId)).toEqual(["ENG-1", "ENG-2"]);
    expect(tickets[0]).toEqual({
      externalId: "ENG-1",
      title: "Add a cart",
      body: "As a buyer…",
      labels: ["nightmill", "web"],
      url: "https://linear.app/acme/issue/ENG-1",
      updatedAt: new Date("2026-12-03T10:00:00.000Z"),
    });
    expect(calls.filter(({ operation }) => operation === "Tickets")).toHaveLength(2);
    expect(calls[0]?.authorization).toBe("lin_api_123");
    expect(JSON.stringify(warnings)).toContain(
      "Mallory changed the description after Alice set it",
    );
    expect(JSON.stringify(warnings)).toContain("set by an app (Slack)");
    // Unchanged since: not read again.
    const before = calls.length;
    await linear.listTickets();
    expect(calls.slice(before).map(({ operation }) => operation)).toEqual(["Tickets", "Tickets"]);
  });

  it("takes an issue again once a person set the label after the change, and only of its team", async () => {
    const { tracker: linear } = tracker([
      {
        identifier: "ENG-3",
        title: "Export",
        labels: ["nightmill"],
        history: [labelled(ALICE), edited(MALLORY), labelled(ALICE, "2026-12-03T09:00:00.000Z")],
      },
      {
        identifier: "OPS-1",
        title: "Other team",
        labels: ["nightmill"],
        team: "OPS",
        history: [labelled(ALICE)],
      },
    ]);
    expect((await linear.getTicket("ENG-3"))?.title).toBe("Export");
    expect(await linear.getTicket("OPS-1")).toBeUndefined();
    expect(await linear.getTicket("ENG-99")).toBeUndefined();
    await expect(linear.getTicket("eng-1; drop")).rejects.toThrow("not a Linear issue");
  });

  it("keeps one progress comment up to date, and moves the issue to done", async () => {
    const issue = {
      identifier: "ENG-1",
      title: "Add a cart",
      labels: ["nightmill"],
      history: [labelled(ALICE)],
    };
    const {
      tracker: linear,
      comments,
      calls,
    } = tracker([issue], { doneState: "Done", token: "oauth-token" });
    await linear.reportProgress("ENG-1", { status: "running", stage: "implementation" });
    await linear.reportProgress("ENG-1", { status: "running", stage: "implementation" });
    await linear.reportProgress("ENG-1", {
      status: "done",
      note: "Merged: https://example.com/pr/7",
    });
    expect(comments.get("uuid-ENG-1")?.map(({ body }) => body)).toEqual([
      "nightmill is done with this.\n\nMerged: https://example.com/pr/7",
    ]);
    const changes = calls.filter(({ operation }) => operation === "Change");
    // The comment, into work once (the team's first started state), the comment again, done.
    expect(changes.map(({ variables }) => Object.keys(variables).sort().join(","))).toEqual([
      "input",
      "id,input",
      "id,input",
      "id,input",
    ]);
    expect(changes[1]?.variables).toEqual({ id: "uuid-ENG-1", input: { stateId: "s-progress" } });
    expect(changes.at(-1)?.variables).toEqual({ id: "uuid-ENG-1", input: { stateId: "s-done" } });
    expect(calls[0]?.authorization).toBe("Bearer oauth-token");
    await linear.comment("ENG-1", "A question.");
    expect(comments.get("uuid-ENG-1")).toHaveLength(2);
    expect(linear.closes("ENG-1")).toBe("Closes ENG-1");
  });

  it("moves an issue into the state named, or not at all, and links to nightmill", async () => {
    const issue = (identifier: string, state = "backlog"): FakeIssue => ({
      identifier,
      title: identifier,
      labels: ["nightmill"],
      state,
      history: [labelled(ALICE)],
    });
    const named = tracker([issue("ENG-2")], { progressState: "Doing" });
    await named.tracker.reportProgress("ENG-2", {
      status: "waiting",
      stage: "story",
      link: "https://nightmill.acme.test/tickets/t-2",
    });
    expect(named.calls.filter(({ operation }) => operation === "Change").at(-1)?.variables).toEqual(
      {
        id: "uuid-ENG-2",
        input: { stateId: "s-doing" },
      },
    );
    expect(named.comments.get("uuid-ENG-2")?.[0]?.body).toBe(
      "nightmill is waiting for you (stage `story`).\n\n[Open in nightmill](https://nightmill.acme.test/tickets/t-2)",
    );
    const off = tracker([issue("ENG-3")], { progressState: false });
    await off.tracker.reportProgress("ENG-3", { status: "running", stage: "story" });
    expect(off.calls.filter(({ operation }) => operation === "Change")).toHaveLength(1);
    // Already further on, such as in review: never moved back.
    const later = tracker([issue("ENG-4", "started")]);
    await later.tracker.reportProgress("ENG-4", { status: "running", stage: "story" });
    expect(later.calls.some(({ operation }) => operation === "Started")).toBe(false);
  });

  it("checks its settings, and needs the key", async () => {
    expect(LinearSettings.parse({ team: "ENG" })).toEqual({ team: "ENG", label: "nightmill" });
    expect(() => LinearSettings.parse({ team: "eng" })).toThrow("team key");
    await expect(
      linear.create({ team: "ENG" }, {
        logger,
        secret: async () => new Secret("lin_api_1"),
      } as never),
    ).resolves.toBeInstanceOf(LinearTracker);
  });
});
