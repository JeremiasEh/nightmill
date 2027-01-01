import { createHmac } from "node:crypto";
import { type FactoryConfig, parseFactoryYaml, type TicketState } from "@nightmill/core";
import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import {
  type BudgetAlert,
  budgetText,
  type Channel,
  messageText,
  Notifier,
  type UnusualCost,
  unusualText,
  type Waiting,
  waitingOf,
} from "./notify.js";

function config(yaml: string): FactoryConfig {
  const result = parseFactoryYaml(`version: 1\nmodels: { default: a/b }\n${yaml}`);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

const pipeline = config(`stages:
  implement: { agent: developer, gate: review, approvers: [role:architect] }
  deploy: { environments: { production: { gate: review, approvers: [group:ops] } } }
`);

describe("what a ticket waits for", () => {
  it("names the gate and who may decide it", () => {
    const at = (state: Partial<TicketState>) =>
      waitingOf(pipeline, { status: "waiting", attempt: 1, ...state } as TicketState);
    expect(
      at({ phase: "gate", stage: "implement", risk: { level: "low", reasons: [] } as never }),
    ).toEqual({
      for: "gate",
      text: "waits for a decision at `implement` (low risk)",
      approvers: ["role:architect"],
    });
    expect(at({ phase: "gate", stage: "deploy", environment: "production" })).toMatchObject({
      text: "waits for a decision at `deploy` → production",
      approvers: ["group:ops"],
    });
    expect(
      at({ phase: "question", stage: "implement", questions: [{ question: "?", options: [] }] }),
    ).toMatchObject({
      for: "question",
      text: "the agent of `implement` asks a question",
    });
    // Only the first line: the rest may be what a run printed.
    expect(
      at({ phase: "blocked", stage: "implement", reason: "the tests failed\nexpected secret" })
        ?.text,
    ).toBe("is blocked at `implement`: the tests failed");
    // Held by a stop or the budget: it goes on by itself, nobody has to do anything.
    expect(at({ phase: "blocked", stage: "implement", held: true })).toBeUndefined();
    expect(waitingOf(pipeline, { status: "running", attempt: 1 } as TicketState)).toBeUndefined();
  });
});

describe("notifications", () => {
  const waiting: Waiting = {
    project: "shop",
    ticket: { id: "t1", externalId: "SHOP-12", title: "Thank <!channel> & co", url: null },
    for: "gate",
    stage: "implement",
    text: "waits for a decision at `implement`",
    approvers: ["role:architect"],
    link: "https://nightmill.example.com/tickets/t1",
  };

  function notifier(channels: Channel[], secrets: Record<string, string>, status = 200) {
    const sent: { url: string; body: unknown; headers: Record<string, string> }[] = [];
    const warnings: unknown[] = [];
    const n = new Notifier({
      channels,
      secret: async (name) => {
        const value = secrets[name];
        if (value === undefined) throw new Error(`secret notifications_${name} is not configured`);
        return new Secret(value);
      },
      fetch: (async (url: URL, init: RequestInit) => {
        sent.push({
          url: String(url),
          body: JSON.parse(String(init.body)),
          headers: init.headers as Record<string, string>,
        });
        return new Response("", { status });
      }) as typeof fetch,
      logger: {
        info() {},
        warn: (_m: string, f: unknown) => warnings.push(f),
        error() {},
        debug() {},
      } as never,
    });
    return { n, sent, warnings };
  }

  const all = ["gate", "question", "blocked"] as const;

  it("tells the channels a notify stage names, if they may hear about the project", async () => {
    const { n, sent } = notifier(
      [
        { name: "releases", kind: "slack", projects: [], events: [] },
        { name: "hook", kind: "webhook", projects: [], events: [] },
        { name: "blog", kind: "slack", projects: ["blog"], events: all },
        { name: "team", kind: "slack", projects: [], events: all },
      ],
      {
        releases: "https://hooks.slack.com/services/T/B/r",
        hook: "https://hooks.example.com/nightmill",
        blog: "https://hooks.slack.com/services/T/B/b",
        team: "https://hooks.slack.com/services/T/B/t",
      },
    );
    const reached = {
      project: "shop",
      ticket: waiting.ticket,
      stage: "announce",
      message: "It is in main.",
      link: waiting.link,
    };
    await n.sendStage(["releases", "hook", "blog"], reached);
    // Not `team`, which the stage does not name; not `blog`, which is for another project.
    expect(sent.map(({ url }) => url).sort()).toEqual([
      "https://hooks.example.com/nightmill",
      "https://hooks.slack.com/services/T/B/r",
    ]);
    expect(sent.find(({ url }) => url.includes("slack"))?.body).toEqual({
      text: 'shop SHOP-12 "Thank &lt;!channel&gt; &amp; co" reached announce: It is in main. <https://nightmill.example.com/tickets/t1|Ticket in nightmill>',
    });
    expect(sent.find(({ url }) => url.includes("hooks.example.com"))?.body).toMatchObject({
      event: "stage.reached",
      text: 'shop SHOP-12 "Thank <!channel> & co" reached announce: It is in main.',
      stage: "announce",
    });
  });

  it("sends each channel what it asked for, in its own form", async () => {
    const { n, sent } = notifier(
      [
        { name: "team", kind: "slack", projects: [], events: all },
        { name: "ops", kind: "teams", projects: ["shop"], events: ["gate"] },
        { name: "hook", kind: "webhook", projects: [], events: all },
        { name: "blog", kind: "slack", projects: ["blog"], events: all },
        { name: "asked", kind: "slack", projects: [], events: ["question"] },
      ],
      {
        team: "https://hooks.slack.com/services/T/B/x",
        ops: "https://teams.example.com/flow",
        hook: "https://hooks.example.com/nightmill",
        hook_signing_key: "k3y",
      },
    );
    await n.send(waiting);
    expect(sent.map(({ url }) => url).sort()).toEqual([
      "https://hooks.example.com/nightmill",
      "https://hooks.slack.com/services/T/B/x",
      "https://teams.example.com/flow",
    ]);
    const slack = sent.find(({ url }) => url.includes("slack"));
    // Nobody gets mentioned by a title.
    expect(slack?.body).toEqual({
      text: 'shop SHOP-12 "Thank &lt;!channel&gt; &amp; co" waits for a decision at `implement`. Who may decide: role:architect. <https://nightmill.example.com/tickets/t1|Open in nightmill>',
    });
    const teams = sent.find(({ url }) => url.includes("teams"))?.body as {
      attachments: { content: { actions: unknown[] } }[];
    };
    expect(teams.attachments[0]?.content.actions).toEqual([
      { type: "Action.OpenUrl", title: "Open in nightmill", url: waiting.link },
    ]);
    const hook = sent.find(({ url }) => url.includes("hooks.example.com"));
    expect(hook?.body).toEqual({ event: "ticket.waiting", ...waiting });
    const body = JSON.stringify(hook?.body);
    expect(hook?.headers["x-nightmill-signature"]).toBe(
      `sha256=${createHmac("sha256", "k3y").update(body).digest("hex")}`,
    );
  });

  it("sends budget alerts to the channels for budgets of the projects it concerns", async () => {
    const { n, sent, warnings } = notifier(
      [
        { name: "team", kind: "slack", projects: [], events: [...all, "budget"] },
        { name: "web", kind: "webhook", projects: ["shop"], events: ["budget"] },
        { name: "blog", kind: "teams", projects: ["blog"], events: ["budget"] },
        { name: "gates", kind: "slack", projects: [], events: ["gate"] },
        { name: "broken", kind: "slack", projects: [], events: ["budget"] },
      ],
      {
        team: "https://hooks.slack.com/services/T/B/x",
        web: "https://hooks.example.com/nightmill",
        blog: "https://teams.example.com/flow",
        gates: "https://hooks.slack.com/services/T/B/gates",
      },
    );
    const alert: BudgetAlert = {
      scope: "group web",
      projects: ["shop", "wiki"],
      period: "month",
      percent: 80,
      spentUsd: 80.5,
      limitUsd: 100,
      link: "https://nightmill.example.com/costs",
    };
    await n.sendBudget(alert);
    expect(sent.map(({ url }) => url).sort()).toEqual([
      "https://hooks.example.com/nightmill",
      "https://hooks.slack.com/services/T/B/x",
    ]);
    expect(sent.find(({ url }) => url.includes("slack"))?.body).toEqual({
      text: "group web has used 80% of the budget for this month ($80.50 of $100.00). <https://nightmill.example.com/costs|Costs in nightmill>",
    });
    expect(sent.find(({ url }) => url.includes("hooks.example.com"))?.body).toEqual({
      event: "budget.alert",
      ...alert,
      text: budgetText(alert),
    });
    // The channel without an address is logged, and the others still hear of it.
    expect(warnings).toEqual([expect.objectContaining({ channel: "broken", scope: "group web" })]);
    // All projects' budget reaches every channel for budgets.
    sent.length = 0;
    await n.sendBudget({ ...alert, scope: "all projects", projects: null, percent: 100 });
    expect(sent).toHaveLength(3);
    expect(
      budgetText({ ...alert, scope: "all projects", projects: null, percent: 100, period: "day" }),
    ).toBe(
      "All projects have used up the budget for today ($80.50 of $100.00): no new runs start until the next day begins (UTC) or the limit is raised.",
    );
  });

  it("tells the channels for budgets of the project about unusual costs", async () => {
    const { n, sent } = notifier(
      [
        { name: "web", kind: "webhook", projects: ["shop"], events: ["budget"] },
        { name: "blog", kind: "slack", projects: ["blog"], events: ["budget"] },
        { name: "team", kind: "teams", projects: [], events: ["budget"] },
      ],
      {
        web: "https://hooks.example.com/nightmill",
        blog: "https://hooks.slack.com/services/T/B/blog",
        team: "https://teams.example.com/flow",
      },
    );
    const alert: UnusualCost = {
      project: "shop",
      ticket: { id: "t1", externalId: "SHOP-12", title: "Add a <!channel> cart" },
      costUsd: 14.2,
      usualUsd: 3,
      link: "https://nightmill.example.com/tickets/t1",
    };
    await n.sendUnusual(alert);
    expect(sent.map(({ url }) => url).sort()).toEqual([
      "https://hooks.example.com/nightmill",
      "https://teams.example.com/flow",
    ]);
    const text =
      'shop: ticket SHOP-12 "Add a <!channel> cart" has cost $14.20, 4.7 times what its tickets usually cost ($3.00).';
    expect(unusualText(alert)).toBe(text);
    expect(sent.find(({ url }) => url.includes("hooks.example.com"))?.body).toEqual({
      event: "cost.unusual",
      ...alert,
      text,
    });
    expect(JSON.stringify(sent.find(({ url }) => url.includes("teams"))?.body)).toContain(
      "Ticket in nightmill",
    );
    expect(unusualText({ ...alert, ticket: null, costUsd: 42, usualUsd: 8 })).toBe(
      "shop spent $42.00 today, 5.3 times a usual day ($8.00).",
    );
  });

  it("logs what it cannot send, without the address, and never throws", async () => {
    const { n, warnings } = notifier(
      [
        { name: "team", kind: "slack", projects: [], events: all },
        { name: "plain", kind: "slack", projects: [], events: all },
        { name: "none", kind: "slack", projects: [], events: all },
      ],
      { team: "https://hooks.slack.com/services/T/B/T0K3N", plain: "http://hooks.example.com/x" },
      500,
    );
    await n.send(waiting);
    const reasons = warnings.map((w) => w as { channel: string; reason: string });
    expect(reasons).toContainEqual(
      expect.objectContaining({ channel: "team", reason: "hooks.slack.com answered 500" }),
    );
    expect(reasons).toContainEqual(
      expect.objectContaining({ channel: "plain", reason: "the address must start with https://" }),
    );
    expect(reasons).toContainEqual(expect.objectContaining({ channel: "none" }));
    expect(JSON.stringify(warnings)).not.toContain("T0K3N");
    await expect(n.test("team", null)).rejects.toThrow("answered 500");
    await expect(n.test("ghost", null)).rejects.toThrow("there is no channel ghost");
  });

  it("writes one line a person reads", () => {
    expect(messageText({ ...waiting, approvers: [] })).toBe(
      'shop SHOP-12 "Thank <!channel> & co" waits for a decision at `implement`.',
    );
  });
});
