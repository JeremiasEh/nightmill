import { RateLimitedError, Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { JiraError, JiraTracker } from "./jira.js";
import jira, { JiraSettings } from "./plugin.js";
import { markdownToWiki } from "./wiki.js";

const ALICE = { accountId: "alice", displayName: "Alice", accountType: "atlassian" };
const MALLORY = { accountId: "mallory", displayName: "Mallory", accountType: "atlassian" };
const AUTOMATION = { accountId: "auto", displayName: "Automation for Jira", accountType: "app" };
const BOT = { accountId: "nightmill-bot", displayName: "nightmill" };

interface FakeIssue {
  key: string;
  summary: string;
  description?: string;
  labels: string[];
  creator: typeof ALICE;
  done?: boolean;
  /** The category of its status: `new` (To Do), `indeterminate` (in work), `done`. */
  category?: "new" | "indeterminate" | "done" | undefined;
  /** The transitions it offers, by name, and the category each leads to. */
  transitions?: [string, "new" | "indeterminate" | "done"][];
  histories: { author: object; created: string; items: object[] }[];
  updated?: string;
}

const labelled = (author: object, created = "2026-12-01T10:00:00.000+0000") => ({
  author,
  created,
  items: [{ field: "labels", fromString: "backend", toString: "backend nightmill" }],
});
const edited = (
  author: object,
  field = "description",
  created = "2026-12-02T10:00:00.000+0000",
) => ({
  author,
  created,
  items: [{ field, fromString: "old", toString: "new" }],
});

/** Jira's REST API v2, as far as the tracker uses it. */
function fakeJira(issues: FakeIssue[], api: "cloud" | "data-center" = "cloud") {
  const requests: { method: string; path: string; body?: unknown; authorization: string }[] = [];
  const comments = new Map<
    string,
    { id: string; author: object; body: string; properties: { key: string }[] }[]
  >();
  let ids = 0;
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const authorization = String(
      (init?.headers as Record<string, string> | undefined)?.authorization,
    );
    requests.push({ method, path: `${pathname}${search}`, body, authorization });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const path = pathname.replace(/^\/jira/, "");
    if (path === "/rest/api/2/myself") return json(BOT);
    if (path === "/rest/api/2/search/jql" && api === "cloud") {
      const open = issues.filter((issue) => !issue.done && issue.labels.includes("nightmill"));
      const start = body.nextPageToken ? Number(body.nextPageToken) : 0;
      const page = open.slice(start, start + 2);
      return json({
        issues: page.map((issue) => ({
          key: issue.key,
          fields: { updated: issue.updated ?? "u1" },
        })),
        ...(start + 2 < open.length ? { nextPageToken: String(start + 2) } : {}),
      });
    }
    if (path === "/rest/api/2/search" && api === "data-center") {
      const open = issues.filter((issue) => !issue.done && issue.labels.includes("nightmill"));
      return json({
        issues: open
          .slice(body.startAt, body.startAt + 2)
          .map((issue) => ({ key: issue.key, fields: { updated: "u1" } })),
        total: open.length,
      });
    }
    const match = /^\/rest\/api\/2\/issue\/([A-Z]+-\d+)(\/.*)?$/.exec(path);
    const issue = issues.find((each) => each.key === match?.[1]);
    if (match === null || issue === undefined)
      return json({ errorMessages: ["Issue does not exist"] }, 404);
    const rest = match[2] ?? "";
    if (rest === "") {
      return json({
        key: issue.key,
        fields: {
          summary: issue.summary,
          description: issue.description ?? null,
          labels: issue.labels,
          updated: issue.updated ?? "u1",
          created: "2026-11-30T10:00:00.000+0000",
          creator: issue.creator,
          status: {
            name: issue.category ?? "In Progress",
            statusCategory: { key: issue.done ? "done" : (issue.category ?? "indeterminate") },
          },
        },
        // Cloud gives only the latest histories with the issue.
        changelog: {
          histories: issue.histories.slice(-1),
          total: issue.histories.length,
          maxResults: 1,
        },
      });
    }
    if (rest === "/changelog") return json({ values: issue.histories, isLast: true });
    if (rest === "/comment" && method === "GET")
      return json({ comments: comments.get(issue.key) ?? [] });
    if (rest === "/comment" && method === "POST") {
      const list = comments.get(issue.key) ?? [];
      list.push({
        id: String(++ids),
        author: BOT,
        body: body.body,
        properties: body.properties ?? [],
      });
      comments.set(issue.key, list);
      return json({ id: String(ids) }, 201);
    }
    const edit = /^\/comment\/(\d+)$/.exec(rest);
    if (edit && method === "PUT") {
      const comment = comments.get(issue.key)?.find(({ id }) => id === edit[1]);
      if (comment) comment.body = body.body;
      return json({});
    }
    const offered = (
      issue.transitions ?? [
        ["In Review", "indeterminate"],
        ["Done", "done"],
      ]
    ).map(([name, category], index) => ({
      id: String(index * 10 + 11),
      name,
      to: { statusCategory: { key: category } },
    }));
    if (rest === "/transitions" && method === "GET") return json({ transitions: offered });
    if (rest === "/transitions" && method === "POST") {
      const chosen = offered.find(({ id }) => id === body.transition.id);
      issue.category = chosen?.to.statusCategory.key as FakeIssue["category"];
      issue.done = issue.category === "done";
      return new Response(null, { status: 204 });
    }
    return json({ errorMessages: ["unexpected"] }, 400);
  }) as typeof fetch;
  return { fake, requests, comments };
}

const logger = () => {
  const warnings: unknown[] = [];
  return {
    warnings,
    logger: {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => warnings.push(args),
      error() {},
    },
  };
};

function tracker(
  issues: FakeIssue[],
  changes: Partial<ConstructorParameters<typeof JiraTracker>[0]> = {},
) {
  const jira = fakeJira(issues, changes.api ?? "cloud");
  const { logger: log, warnings } = logger();
  const created = new JiraTracker({
    url: "https://acme.atlassian.net",
    api: "cloud",
    project: "SHOP",
    label: "nightmill",
    email: "bot@acme.test",
    token: new Secret("jira-token-1"),
    logger: log,
    fetch: jira.fake,
    ...changes,
  });
  return { tracker: created, warnings, ...jira };
}

const issue = (key: string, changes: Partial<FakeIssue> = {}): FakeIssue => ({
  key,
  summary: `Summary of ${key}`,
  description: "h2. Goal\nDo *it*.",
  labels: ["backend", "nightmill"],
  creator: ALICE,
  histories: [labelled(ALICE)],
  ...changes,
});

describe("the Jira tracker", () => {
  it("tells when Jira asks to wait", async () => {
    const { tracker: limited } = tracker([], {
      fetch: (async () =>
        new Response("{}", { status: 429, headers: { "retry-after": "120" } })) as typeof fetch,
    });
    const error = await limited.listTickets().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).until.getTime()).toBeGreaterThan(Date.now() + 100_000);
  });

  it("takes the open issues with the label, in pages, and reads each again only after a change", async () => {
    const issues = [
      issue("SHOP-1"),
      issue("SHOP-2"),
      issue("SHOP-3"),
      issue("SHOP-4", { done: true }),
    ];
    const t = tracker(issues);
    const tickets = await t.tracker.listTickets();
    expect(tickets.map(({ externalId }) => externalId)).toEqual(["SHOP-1", "SHOP-2", "SHOP-3"]);
    expect(tickets[0]).toEqual({
      externalId: "SHOP-1",
      title: "Summary of SHOP-1",
      body: "h2. Goal\nDo *it*.",
      labels: ["backend", "nightmill"],
      url: "https://acme.atlassian.net/browse/SHOP-1",
      updatedAt: expect.any(Date),
    });
    const search = t.requests.find(({ path }) => path === "/rest/api/2/search/jql");
    expect(search?.body).toMatchObject({
      jql: 'project = "SHOP" AND labels = "nightmill" AND statusCategory != Done ORDER BY created ASC',
    });
    expect(search?.authorization).toBe(
      `Basic ${Buffer.from("bot@acme.test:jira-token-1").toString("base64")}`,
    );
    const reads = () => t.requests.filter(({ path }) => /\/issue\/SHOP-\d\?/.test(path)).length;
    expect(reads()).toBe(3);
    await t.tracker.listTickets();
    expect(reads()).toBe(3);
    (issues[1] as FakeIssue).updated = "u2";
    await t.tracker.listTickets();
    expect(reads()).toBe(4);
  });

  it("counts a label a person set, at the start or later, and edits by that person", async () => {
    const t = tracker([
      issue("SHOP-1", { histories: [] }),
      issue("SHOP-2", { histories: [labelled(ALICE), edited(ALICE)] }),
      // Earlier edits by others were read by whoever set the label afterwards.
      issue("SHOP-3", {
        histories: [edited(MALLORY, "summary", "2026-11-30T12:00:00.000+0000"), labelled(ALICE)],
      }),
    ]);
    expect((await t.tracker.listTickets()).map(({ externalId }) => externalId)).toEqual([
      "SHOP-1",
      "SHOP-2",
      "SHOP-3",
    ]);
    expect(t.warnings).toEqual([]);
  });

  it("refuses labels set by apps, and text that someone else changed afterwards, saying so once", async () => {
    const t = tracker([
      issue("SHOP-1", { histories: [labelled(AUTOMATION)] }),
      issue("SHOP-2", { histories: [labelled(ALICE), edited(MALLORY)] }),
      issue("SHOP-3", { histories: [labelled(ALICE), edited(MALLORY, "summary")] }),
      // Set again by Alice after Mallory's change: she has read it.
      issue("SHOP-4", {
        histories: [
          labelled(ALICE),
          edited(MALLORY),
          {
            author: ALICE,
            created: "2026-12-03T10:00:00.000+0000",
            items: [{ field: "labels", fromString: "backend", toString: "backend nightmill" }],
          },
        ],
      }),
    ]);
    expect((await t.tracker.listTickets()).map(({ externalId }) => externalId)).toEqual(["SHOP-4"]);
    expect(
      t.warnings.map((warning) => (warning as [string, { reason: string }])[1].reason),
    ).toEqual([
      "the label was set by an app (Automation for Jira), not a person",
      "Mallory changed the description after Alice set it; set the label again once you have read it",
      "Mallory changed the summary after Alice set it; set the label again once you have read it",
    ]);
    await t.tracker.getTicket("SHOP-2");
    expect(t.warnings).toHaveLength(3);
  });

  it("reads an issue again before a run, and none that is done, gone or without the label", async () => {
    const issues = [
      issue("SHOP-1"),
      issue("SHOP-2", { done: true }),
      issue("SHOP-3", { labels: ["backend"] }),
    ];
    const t = tracker(issues);
    expect((await t.tracker.getTicket("SHOP-1"))?.title).toBe("Summary of SHOP-1");
    expect(await t.tracker.getTicket("SHOP-2")).toBeUndefined();
    expect(await t.tracker.getTicket("SHOP-3")).toBeUndefined();
    expect(await t.tracker.getTicket("SHOP-9")).toBeUndefined();
    await expect(t.tracker.getTicket("issue-1")).rejects.toThrow("not a Jira issue key");
  });

  it("keeps one comment up to date, its own, and moves the issue on when done", async () => {
    const issues = [issue("SHOP-1")];
    const t = tracker(issues, { doneTransition: "done" });
    // Someone else's comment with the property does not count.
    t.comments.set("SHOP-1", [
      { id: "90", author: MALLORY, body: "x", properties: [{ key: "nightmill.progress" }] },
    ]);
    await t.tracker.reportProgress("SHOP-1", { status: "running", stage: "build" });
    await t.tracker.reportProgress("SHOP-1", { status: "running", stage: "build" });
    await t.tracker.reportProgress("SHOP-1", {
      status: "waiting",
      stage: "review",
      note: "Review [the pull request](https://github.com/acme/shop/pull/7).",
    });
    const own = t.comments.get("SHOP-1")?.filter(({ author }) => author === BOT);
    expect(own).toEqual([
      {
        id: "1",
        author: BOT,
        body: "nightmill is waiting for you (stage {{review}}).\n\nReview [the pull request|https://github.com/acme/shop/pull/7].",
        properties: [{ key: "nightmill.progress", value: { progress: true } }],
      },
    ]);
    expect(t.requests.filter(({ method }) => method !== "GET").map(({ method }) => method)).toEqual(
      ["POST", "PUT"],
    );
    await t.tracker.comment("SHOP-1", "A question: **which** format?");
    expect(t.comments.get("SHOP-1")?.at(-1)?.body).toBe("A question: *which* format?");
    await t.tracker.reportProgress("SHOP-1", { status: "done" });
    expect(issues[0]?.done).toBe(true);
    expect(t.requests.at(-1)).toMatchObject({ method: "POST", body: { transition: { id: "21" } } });
  });

  it("moves an issue into work and to done, with the only transition or the one named", async () => {
    const transitions: FakeIssue["transitions"] = [
      ["In Review", "indeterminate"],
      ["In Progress", "indeterminate"],
      ["Done", "done"],
      ["Won't do", "done"],
    ];
    const issues = [issue("SHOP-1", { category: "new", transitions })];
    const t = tracker(issues, { doneTransition: "Done" });
    const moves = () =>
      t.requests.filter(({ path, method }) => method === "POST" && path.endsWith("/transitions"));
    await t.tracker.reportProgress("SHOP-1", {
      status: "running",
      stage: "story",
      link: "https://nightmill.acme.test/tickets/t-1",
    });
    // Of two ways into work, the one about progress.
    expect(moves().map(({ body }) => body)).toEqual([{ transition: { id: "21" } }]);
    expect(issues[0]?.category).toBe("indeterminate");
    expect(t.comments.get("SHOP-1")?.[0]?.body).toBe(
      "nightmill is working on this (stage {{story}}).\n\n[Open in nightmill|https://nightmill.acme.test/tickets/t-1]",
    );
    // Already in work: not moved again, not back, also not while it waits.
    await t.tracker.reportProgress("SHOP-1", { status: "waiting", stage: "review" });
    expect(moves()).toHaveLength(1);
    await t.tracker.reportProgress("SHOP-1", { status: "done" });
    expect(moves().at(-1)?.body).toEqual({ transition: { id: "31" } });
    expect(issues[0]?.done).toBe(true);
    await t.tracker.reportProgress("SHOP-1", { status: "running", stage: "story" });
    expect(moves()).toHaveLength(2);

    // Without a name, done only where there is one way to it; else it says so.
    const unclear = [issue("SHOP-2", { category: "new", transitions })];
    const u = tracker(unclear, { progressTransition: false });
    await u.tracker.reportProgress("SHOP-2", { status: "running", stage: "story" });
    await u.tracker.reportProgress("SHOP-2", { status: "done" });
    expect(
      u.requests.some(({ path, method }) => method === "POST" && path.endsWith("/transitions")),
    ).toBe(false);
    expect(JSON.stringify(u.warnings)).toContain("doneTransition");
    const simple = [
      issue("SHOP-3", {
        category: "new",
        transitions: [
          ["In Arbeit", "indeterminate"],
          ["Fertig", "done"],
        ],
      }),
    ];
    const s = tracker(simple);
    await s.tracker.reportProgress("SHOP-3", { status: "running", stage: "story" });
    expect(simple[0]?.category).toBe("indeterminate");
    await s.tracker.reportProgress("SHOP-3", { status: "done" });
    expect(simple[0]?.done).toBe(true);
  });

  it("speaks to Data Center with a personal access token, and pages by position", async () => {
    const t = tracker([issue("SHOP-1"), issue("SHOP-2"), issue("SHOP-3")], {
      api: "data-center",
      url: "https://jira.acme.test/jira/",
      email: undefined,
    });
    expect(await t.tracker.listTickets()).toHaveLength(3);
    expect(t.requests[0]).toMatchObject({
      path: "/jira/rest/api/2/search",
      authorization: "Bearer jira-token-1",
      body: { startAt: 0 },
    });
    expect(
      t.requests
        .filter(({ path }) => path.endsWith("/search"))
        .map(({ body }) => (body as { startAt: number }).startAt),
    ).toEqual([0, 2]);
  });

  it("says what Jira answered, never the token", async () => {
    const t = tracker([]);
    const error = await t.tracker.comment("SHOP-9", "x").catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as Error).message).toBe(
      "Jira answered 404 to POST /rest/api/2/issue/SHOP-9/comment: Issue does not exist",
    );
    expect((error as Error).message).not.toContain("jira-token-1");
  });
});

describe("the jira tracker plugin", () => {
  it("checks its settings", async () => {
    expect(
      JiraSettings.parse({ url: "https://acme.atlassian.net", project: "SHOP", email: "a@b.test" }),
    ).toEqual({
      url: "https://acme.atlassian.net",
      api: "cloud",
      project: "SHOP",
      label: "nightmill",
      email: "a@b.test",
    });
    for (const settings of [
      { url: "https://acme.atlassian.net", project: "SHOP" },
      { url: "http://jira.test", project: "SHOP", api: "data-center" },
      { url: "https://jira.test", project: 'SHOP" OR 1=1', api: "data-center" },
      { url: "https://jira.test", project: "SHOP", api: "data-center", label: 'a" OR "b' },
      { url: "https://jira.test", project: "SHOP", api: "data-center", label: "two words" },
    ]) {
      expect(() => JiraSettings.parse(settings)).toThrow();
    }
    const { logger: log } = logger();
    const created = await jira.create(
      { url: "https://jira.test", project: "SHOP", api: "data-center" },
      { logger: log, secret: async (name) => new Secret(`${name} value`) },
    );
    expect(created).toBeInstanceOf(JiraTracker);
  });
});

describe("Markdown for Jira", () => {
  it("turns what nightmill writes into Jira's wiki markup", () => {
    expect(
      markdownToWiki(
        [
          "## Plan",
          "Use `a*b` and **bold**, *italic*, [docs](https://x.test/a).",
          "- one",
          "  - nested",
          "1. first",
          "> quoted",
          "```ts",
          "const a = **b**;",
          "```",
        ].join("\n"),
      ),
    ).toBe(
      [
        "h2. Plan",
        "Use {{a*b}} and *bold*, _italic_, [docs|https://x.test/a].",
        "* one",
        "** nested",
        "# first",
        "bq. quoted",
        "{code:ts}",
        "const a = **b**;",
        "{code}",
      ].join("\n"),
    );
  });
});
