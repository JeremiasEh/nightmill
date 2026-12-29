import { Secret, WebhookRefused } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { GitLabHost } from "./gitlab.js";
import { GitLabIssuesTracker } from "./issues.js";
import gitlab, { GitLabSettings, gitlabIssuesPlugin } from "./plugin.js";
import { readGitLabDelivery } from "./webhook.js";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const BOT = { id: 1, username: "project_7_bot" };
const ALICE = { id: 2, username: "alice" };
const BOB = { id: 3, username: "bob" };
const GUEST = { id: 4, username: "guest" };
const ROLES: Record<number, number> = { 1: 30, 2: 40, 3: 30, 4: 10 };
const repo = { host: "gitlab.example.com", path: "acme/web/shop" };
const PROJECT = "/api/v4/projects/acme%2Fweb%2Fshop";

type Handler = (request: { method: string; path: string; body: unknown }) => unknown;

/** GitLab's REST API v4: answers by method and path, and records what it was asked. */
function fakeGitLab(routes: Record<string, unknown | Handler>) {
  const requests: { method: string; path: string; body: unknown; token: string }[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const { pathname, search, searchParams } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const token = String((init?.headers as Record<string, string> | undefined)?.["private-token"]);
    requests.push({ method, path: `${pathname}${search}`, body, token });
    const member = new RegExp(`^${PROJECT.replaceAll("%", "%")}/members/all/(\\d+)$`).exec(
      pathname,
    );
    if (member) {
      const level = ROLES[Number(member[1])];
      return level === undefined
        ? new Response('{"message":"404 Not found"}', { status: 404 })
        : Response.json({ access_level: level, state: "active" });
    }
    if (pathname === "/api/v4/user") return Response.json(BOT);
    const route = routes[`${method} ${pathname}`];
    if (route === undefined) return new Response('{"message":"404 Not found"}', { status: 404 });
    const answer =
      typeof route === "function" ? (route as Handler)({ method, path: pathname, body }) : route;
    if (answer instanceof Response) return answer;
    // Two items a page, to see that every page is read.
    if (Array.isArray(answer) && method === "GET") {
      const page = Number(searchParams.get("page") ?? "1");
      const items = answer.slice((page - 1) * 2, page * 2);
      const next = page * 2 < answer.length ? String(page + 1) : "";
      return Response.json(items, { headers: { "x-next-page": next } });
    }
    return Response.json(answer ?? {});
  }) as typeof fetch;
  return { fake, requests };
}

const host = (routes: Record<string, unknown | Handler>) => {
  const api = fakeGitLab(routes);
  return {
    ...api,
    host: new GitLabHost({
      url: "https://gitlab.example.com",
      token: new Secret("glpat-1"),
      fetch: api.fake,
    }),
  };
};

const mergeRequest = (changes: object = {}) => ({
  iid: 7,
  web_url: "https://gitlab.example.com/acme/web/shop/-/merge_requests/7",
  state: "opened",
  title: "Add a cart",
  source_branch: "nightmill/shop-1",
  target_branch: "main",
  sha: SHA2,
  author: BOT,
  source_project_id: 9,
  target_project_id: 9,
  detailed_merge_status: "mergeable",
  ...changes,
});

describe("GitLab as SCM host", () => {
  it("gives git a token for the project, and names its default branch", async () => {
    const { host: gl, requests } = host({ [`GET ${PROJECT}`]: { default_branch: "trunk" } });
    const remote = await gl.remote(repo);
    expect(remote.url).toBe("https://gitlab.example.com/acme/web/shop.git");
    expect(remote.headers.Authorization?.reveal()).toBe(
      `Basic ${Buffer.from("oauth2:glpat-1").toString("base64")}`,
    );
    expect(await gl.defaultBranch(repo)).toBe("trunk");
    expect(requests[0]?.token).toBe("glpat-1");
    await expect(gl.remote({ host: "gitlab.com", path: "acme/shop" })).rejects.toThrow("is not on");
    await expect(gl.defaultBranch({ ...repo, path: "acme/../x" })).rejects.toThrow(
      "not a GitLab project",
    );
  });

  it("opens, finds, lists, updates and comments on merge requests", async () => {
    const { host: gl, requests } = host({
      [`POST ${PROJECT}/merge_requests`]: mergeRequest({ title: "Draft: Add a cart" }),
      [`GET ${PROJECT}/merge_requests`]: [
        mergeRequest({ iid: 5, source_project_id: 10 }),
        mergeRequest(),
        mergeRequest({ iid: 8, source_branch: "other" }),
      ],
      [`PUT ${PROJECT}/merge_requests/7`]: mergeRequest({ title: "Better" }),
      [`POST ${PROJECT}/merge_requests/7/notes`]: { id: 1 },
    });
    const opened = await gl.openChangeRequest(repo, {
      head: "nightmill/shop-1",
      base: "main",
      title: "Add a cart",
      body: "Text",
      draft: true,
    });
    expect(opened).toEqual({
      id: "7",
      number: 7,
      url: "https://gitlab.example.com/acme/web/shop/-/merge_requests/7",
      state: "open",
      title: "Draft: Add a cart",
      head: "nightmill/shop-1",
      base: "main",
      headSha: SHA2,
      author: "project_7_bot",
      fromFork: false,
    });
    expect(requests[0]?.body).toEqual({
      source_branch: "nightmill/shop-1",
      target_branch: "main",
      title: "Draft: Add a cart",
      description: "Text",
      allow_collaboration: false,
    });
    // The one from a fork with the same branch name is not ours.
    expect((await gl.findChangeRequest(repo, "nightmill/shop-1"))?.number).toBe(7);
    expect(
      (await gl.listChangeRequests(repo)).map(({ number, fromFork }) => [number, fromFork]),
    ).toEqual([
      [5, true],
      [7, false],
      [8, false],
    ]);
    expect((await gl.updateChangeRequest(repo, "7", { body: "New" })).title).toBe("Better");
    expect(requests.find(({ method }) => method === "PUT")?.body).toEqual({ description: "New" });
    await gl.comment(repo, "7", "Hello");
    await expect(gl.comment(repo, "7; x", "Hello")).rejects.toThrow("not a merge request");
  });

  it("reads checks: jobs and statuses, without manual jobs and allowed failures", async () => {
    const statuses = (list: object[]) =>
      host({ [`GET ${PROJECT}/repository/commits/${SHA1}/statuses`]: list }).host.checks(
        repo,
        SHA1,
      );
    expect(await statuses([])).toEqual({ state: "none", failures: [] });
    expect(
      await statuses([
        { name: "test", status: "success" },
        { name: "deploy", status: "manual" },
        { name: "lint", status: "failed", allow_failure: true },
      ]),
    ).toEqual({ state: "passed", failures: [] });
    expect(
      await statuses([
        { name: "test", status: "failed", target_url: "https://ci/1", description: "2 failed" },
        { name: "e2e", status: "created" },
      ]),
    ).toEqual({
      state: "pending",
      failures: [{ name: "test", url: "https://ci/1", summary: "2 failed" }],
    });
    expect((await statuses([{ name: "test", status: "canceled" }])).state).toBe("failed");
    await expect(statuses([])).resolves.toBeDefined();
    await expect(host({}).host.checks(repo, "main")).rejects.toThrow("not a commit id");
  });

  it("reports its own checks, and takes a report of the state it has as done", async () => {
    let answer: Response | undefined;
    const { host: gl, requests } = host({
      [`POST ${PROJECT}/statuses/${SHA1}`]: () => answer ?? {},
    });
    await gl.reportCheck(repo, SHA1, {
      name: "nightmill/build",
      state: "passed",
      description: "x".repeat(300),
    });
    expect(requests[0]?.body).toEqual({
      state: "success",
      name: "nightmill/build",
      description: "x".repeat(255),
    });
    answer = Response.json(
      { message: "Cannot transition status via :run from :running" },
      { status: 400 },
    );
    await gl.reportCheck(repo, SHA1, {
      name: "nightmill/build",
      state: "pending",
      description: "",
    });
    answer = Response.json({ message: "403 Forbidden" }, { status: 403 });
    await expect(
      gl.reportCheck(repo, SHA1, { name: "n", state: "failed", description: "" }),
    ).rejects.toThrow("GitLab answered 403 to POST");
  });

  it("starts a pipeline of a ref with variables, and follows it", async () => {
    const { host: gl, requests } = host({
      [`POST ${PROJECT}/pipeline`]: {
        id: 41,
        web_url: "https://gitlab.com/acme/shop/-/pipelines/41",
        status: "created",
      },
      [`GET ${PROJECT}/pipelines/41`]: {
        id: 41,
        web_url: "https://gitlab.com/acme/shop/-/pipelines/41",
        status: "success",
      },
    });
    const started = await gl.startPipeline(repo, {
      ref: "main",
      inputs: { ENVIRONMENT: "production" },
    });
    expect(started).toEqual({
      id: "41",
      url: "https://gitlab.com/acme/shop/-/pipelines/41",
      state: "queued",
    });
    expect(requests[0]?.body).toEqual({
      ref: "main",
      variables: [{ key: "ENVIRONMENT", value: "production", variable_type: "env_var" }],
    });
    expect((await gl.pipeline(repo, "41")).state).toBe("succeeded");
    await expect(gl.pipeline(repo, "41/../x")).rejects.toThrow("not a pipeline");
    await expect(gl.startPipeline(repo, { ref: "main", inputs: { "a-b": "x" } })).rejects.toThrow(
      "not a GitLab variable name",
    );
    await expect(
      gl.startPipeline(repo, { workflow: "deploy.yml", ref: "main", inputs: {} }),
    ).rejects.toThrow("leave out workflow");
  });

  it("merges only the commit it was told, when GitLab says it can, and says why not", async () => {
    const merge = (request: object, answer?: Response) => {
      const api = host({
        [`GET ${PROJECT}/merge_requests/7`]: mergeRequest(request),
        [`PUT ${PROJECT}/merge_requests/7/merge`]: () => answer ?? {},
      });
      return {
        api,
        outcome: api.host.mergeChangeRequest(repo, "7", { sha: SHA2, method: "squash" }),
      };
    };
    const ok = merge({});
    expect(await ok.outcome).toEqual({ merged: true });
    expect(ok.api.requests.at(-1)?.body).toEqual({
      sha: SHA2,
      squash: true,
      should_remove_source_branch: false,
    });
    expect(await merge({ detailed_merge_status: "ci_still_running" }).outcome).toEqual({
      merged: false,
      reason: "GitLab says: ci still running",
      retry: true,
    });
    expect(await merge({ detailed_merge_status: "not_approved" }).outcome).toMatchObject({
      retry: false,
    });
    expect(await merge({ sha: SHA1 }).outcome).toMatchObject({
      reason: "the merge request has new commits",
    });
    expect(await merge({ state: "merged" }).outcome).toMatchObject({ merged: false });
    expect(
      await merge({}, Response.json({ message: "405 Method Not Allowed" }, { status: 405 }))
        .outcome,
    ).toEqual({ merged: false, reason: "GitLab says: 405 Method Not Allowed", retry: false });
  });

  it("makes reviews from approvals, requested changes and comments, each on its commit", async () => {
    const { host: gl } = host({
      [`GET ${PROJECT}/merge_requests/7/versions`]: [
        { head_commit_sha: SHA2, created_at: "2026-12-02T00:00:00Z" },
        { head_commit_sha: SHA1, created_at: "2026-12-01T00:00:00Z" },
      ],
      [`GET ${PROJECT}/merge_requests/7/notes`]: [
        {
          id: 1,
          body: "approved this merge request",
          system: true,
          created_at: "2026-12-01T10:00:00Z",
          author: BOB,
          type: null,
        },
        {
          id: 2,
          body: "nightmill is working",
          system: false,
          created_at: "2026-12-02T09:00:00Z",
          author: BOT,
          type: null,
        },
        {
          id: 3,
          body: "Use a map here.",
          system: false,
          created_at: "2026-12-02T10:00:00Z",
          author: ALICE,
          type: "DiffNote",
          position: { head_sha: SHA2, new_path: "src/cart.ts", new_line: 12, old_line: null },
        },
        {
          id: 4,
          body: "Looks odd overall.",
          system: false,
          created_at: "2026-12-02T10:01:00Z",
          author: ALICE,
          type: null,
        },
        {
          id: 5,
          body: "requested changes",
          system: true,
          created_at: "2026-12-02T10:02:00Z",
          author: ALICE,
          type: null,
        },
        {
          id: 6,
          body: "Please merge!",
          system: false,
          created_at: "2026-12-02T11:00:00Z",
          author: GUEST,
          type: null,
        },
        {
          id: 7,
          body: "approved this merge request",
          system: true,
          created_at: "2026-12-02T12:00:00Z",
          author: BOB,
          type: null,
        },
        {
          id: 8,
          body: "unapproved this merge request",
          system: true,
          created_at: "2026-12-02T12:30:00Z",
          author: BOB,
          type: null,
        },
        {
          id: 9,
          body: "added 1 commit",
          system: true,
          created_at: "2026-12-02T12:40:00Z",
          author: BOB,
          type: null,
        },
      ],
    });
    const reviews = await gl.listReviews(repo, "7");
    expect(
      reviews.map(({ id, author, verdict, commitSha, canWrite }) => [
        id,
        author,
        verdict,
        commitSha,
        canWrite,
      ]),
    ).toEqual([
      ["3", "alice", "commented", SHA2, true],
      ["4", "alice", "commented", SHA2, true],
      ["5", "alice", "changes_requested", SHA2, true],
      ["6", "guest", "commented", SHA2, false],
    ]);
    expect(reviews[0]?.comments).toEqual([
      {
        author: "alice",
        body: "Use a map here.",
        path: "src/cart.ts",
        line: 12,
        url: "https://gitlab.example.com/acme/web/shop/-/merge_requests/7#note_3",
      },
    ]);
    expect(reviews[0]?.body).toBe("");
    expect(reviews[1]?.body).toBe("Looks odd overall.");
  });

  it("lists the projects the token may push to", async () => {
    const { host: gl, requests } = host({
      "GET /api/v4/projects": [
        { path_with_namespace: "acme/shop", visibility: "private", default_branch: "main" },
        { path_with_namespace: "acme/empty", visibility: "public", default_branch: null },
        { path_with_namespace: "acme/site", visibility: "public", default_branch: "main" },
      ],
    });
    expect(await gl.listRepositories()).toEqual([
      { path: "acme/shop", private: true, defaultBranch: "main" },
      { path: "acme/site", private: false, defaultBranch: "main" },
    ]);
    expect(requests[0]?.path).toContain("min_access_level=30");
  });
});

const issue = (iid: number, changes: object = {}) => ({
  iid,
  title: `Issue ${iid}`,
  description: "Do it.<!-- hidden -->",
  labels: ["nightmill"],
  web_url: `https://gitlab.example.com/acme/web/shop/-/issues/${iid}`,
  state: "opened",
  updated_at: "2026-12-01T00:00:00Z",
  created_at: "2026-11-30T00:00:00Z",
  author: GUEST,
  ...changes,
});
const labelled = (user: object, created_at = "2026-12-01T00:00:00Z") => ({
  user,
  created_at,
  action: "add",
  label: { name: "nightmill" },
});

function issues(routes: Record<string, unknown | Handler>) {
  const api = fakeGitLab(routes);
  const warnings: unknown[][] = [];
  const tracker = new GitLabIssuesTracker({
    url: "https://gitlab.example.com",
    token: new Secret("glpat-1"),
    repo,
    label: "nightmill",
    logger: {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => warnings.push(args),
      error() {},
    },
    fetch: api.fake,
  });
  return { ...api, tracker, warnings };
}

describe("GitLab issues as tickets", () => {
  it("takes issues labelled by people who may push, unless someone else changed the text since", async () => {
    const t = issues({
      [`GET ${PROJECT}/issues`]: [
        issue(1),
        issue(2),
        issue(3),
        issue(4),
        issue(5, { author: ALICE }),
      ],
      [`GET ${PROJECT}/issues/1/resource_label_events`]: [labelled(ALICE)],
      [`GET ${PROJECT}/issues/1/notes`]: [
        {
          body: "changed the description",
          system: true,
          created_at: "2026-11-30T12:00:00Z",
          author: GUEST,
        },
      ],
      [`GET ${PROJECT}/issues/2/resource_label_events`]: [labelled(GUEST)],
      [`GET ${PROJECT}/issues/2/notes`]: [],
      [`GET ${PROJECT}/issues/3/resource_label_events`]: [labelled(ALICE)],
      [`GET ${PROJECT}/issues/3/notes`]: [
        {
          body: "changed title from **a** to **b**",
          system: true,
          created_at: "2026-12-01T01:00:00Z",
          author: GUEST,
        },
      ],
      [`GET ${PROJECT}/issues/4/resource_label_events`]: [labelled(ALICE)],
      [`GET ${PROJECT}/issues/4/notes`]: [
        {
          body: "changed the description",
          system: true,
          created_at: "2026-12-01T01:00:00Z",
          author: ALICE,
        },
      ],
      // Opened with the label by a maintainer.
      [`GET ${PROJECT}/issues/5/resource_label_events`]: [],
      [`GET ${PROJECT}/issues/5/notes`]: [],
    });
    const tickets = await t.tracker.listTickets();
    expect(tickets.map(({ externalId }) => externalId)).toEqual(["issue-1", "issue-4", "issue-5"]);
    expect(tickets[0]).toEqual({
      externalId: "issue-1",
      title: "Issue 1",
      body: "Do it.",
      labels: ["nightmill"],
      url: "https://gitlab.example.com/acme/web/shop/-/issues/1",
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    });
    expect(t.warnings.map((warning) => (warning[1] as { reason: string }).reason)).toEqual([
      "the label was set by guest, who may not push to the project",
      "guest changed the text after alice set the label; set it again once you have read it",
    ]);
    // Unchanged issues are not read again, and refusals not said again.
    const reads = t.requests.length;
    await t.tracker.listTickets();
    expect(t.requests.slice(reads).every(({ path }) => path.startsWith(`${PROJECT}/issues?`))).toBe(
      true,
    );
    expect(t.warnings).toHaveLength(2);
  });

  it("reads an issue again before a run, and none that is closed, gone or without the label", async () => {
    const t = issues({
      [`GET ${PROJECT}/issues/1`]: issue(1),
      [`GET ${PROJECT}/issues/1/resource_label_events`]: [labelled(ALICE)],
      [`GET ${PROJECT}/issues/1/notes`]: [],
      [`GET ${PROJECT}/issues/2`]: issue(2, { state: "closed" }),
      [`GET ${PROJECT}/issues/3`]: issue(3, { labels: [] }),
    });
    expect((await t.tracker.getTicket("issue-1"))?.title).toBe("Issue 1");
    expect(await t.tracker.getTicket("issue-2")).toBeUndefined();
    expect(await t.tracker.getTicket("issue-3")).toBeUndefined();
    expect(await t.tracker.getTicket("issue-9")).toBeUndefined();
    expect(t.tracker.closes("issue-1")).toBe("Closes #1");
    await expect(t.tracker.getTicket("SHOP-1")).rejects.toThrow("not an issue");
  });

  it("keeps one comment of its own up to date", async () => {
    const notes: { id: number; body: string; system: boolean; author: object }[] = [
      { id: 50, body: "<!-- nightmill:progress -->\nfake", system: false, author: GUEST },
    ];
    const t = issues({
      [`GET ${PROJECT}/issues/1/notes`]: () => notes,
      [`POST ${PROJECT}/issues/1/notes`]: ({ body }: { body: unknown }) => {
        notes.push({ id: 51, body: (body as { body: string }).body, system: false, author: BOT });
        return { id: 51 };
      },
      [`PUT ${PROJECT}/issues/1/notes/51`]: ({ body }: { body: unknown }) => {
        (notes[1] as { body: string }).body = (body as { body: string }).body;
        return {};
      },
    });
    await t.tracker.reportProgress("issue-1", { status: "running", stage: "build" });
    await t.tracker.reportProgress("issue-1", { status: "running", stage: "build" });
    await t.tracker.reportProgress("issue-1", {
      status: "done",
      note: "Merged !7.",
      link: "https://nm.test/tickets/t-1",
    });
    expect(notes.map(({ id, body }) => [id, body])).toEqual([
      [50, "<!-- nightmill:progress -->\nfake"],
      [
        51,
        "<!-- nightmill:progress -->\nnightmill is done with this.\n\nMerged !7.\n\n[Open in nightmill](https://nm.test/tickets/t-1)",
      ],
    ]);
    expect(t.requests.filter(({ method }) => method !== "GET").map(({ method }) => method)).toEqual(
      ["POST", "PUT"],
    );
  });
});

describe("the gitlab plugins", () => {
  it("check their settings and share the token", async () => {
    expect(GitLabSettings.parse({})).toEqual({ url: "https://gitlab.com" });
    expect(() => GitLabSettings.parse({ url: "http://gitlab.test" })).toThrow();
    expect(() => GitLabSettings.parse({ url: "https://user:pw@gitlab.test" })).toThrow();
    const asked: string[] = [];
    const context = {
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      secret: async (name: string) => {
        asked.push(name);
        return new Secret("t");
      },
    };
    expect(await gitlab.create({ url: "https://gitlab.test" }, context)).toBeInstanceOf(GitLabHost);
    expect(
      await gitlabIssuesPlugin.create(
        { url: "https://gitlab.test", repository: "acme/shop" },
        context,
      ),
    ).toBeInstanceOf(GitLabIssuesTracker);
    expect(asked).toEqual(["token", "token"]);
    await expect(
      gitlabIssuesPlugin.create({ url: "https://gitlab.test", repository: "../x" }, context),
    ).rejects.toThrow();
  });
});

describe("GitLab's webhooks", () => {
  const delivery = (
    token: string | undefined,
    body = '{"project":{"path_with_namespace":"acme/web/shop"}}',
  ) => ({
    headers: {
      ...(token === undefined ? {} : { "x-gitlab-token": token }),
      "x-gitlab-event": "Note Hook",
    },
    body: Buffer.from(body),
  });
  const host = (secret?: string) =>
    new GitLabHost({
      url: "https://gitlab.example.com",
      token: new Secret("glpat-1"),
      ...(secret === undefined
        ? {}
        : {
            webhookSecret: async () => {
              if (secret === "missing") throw new Error("no secret gitlab_webhook_secret");
              return new Secret(secret);
            },
          }),
    });

  it("names the project of a delivery with the right token", async () => {
    expect(await host("s3cret").readWebhook(delivery("s3cret"))).toEqual({
      repos: [{ host: "gitlab.example.com", path: "acme/web/shop" }],
    });
    expect(await host("s3cret").readWebhook(delivery("s3cret", "{}"))).toEqual({ repos: [] });
    expect(
      readGitLabDelivery(delivery("s3cret"), new Secret("s3cret\n"), "gitlab.example.com").repos,
    ).toHaveLength(1);
  });

  it.each([
    ["no token", "s3cret", undefined, "does not match"],
    ["another token", "s3cret", "guess", "does not match"],
    ["a prefix of the token", "s3cret", "s3cre", "does not match"],
    ["no secret set", "missing", "s3cret", "no webhook secret"],
    ["an empty secret", " ", "", "empty"],
  ])("refuses a delivery with %s", async (_, secret, token, message) => {
    await expect(host(secret).readWebhook(delivery(token))).rejects.toThrow(message);
    await expect(host(secret).readWebhook(delivery(token))).rejects.toBeInstanceOf(WebhookRefused);
  });

  it("refuses all deliveries without a way to the secret, and bodies that are no JSON", async () => {
    await expect(host().readWebhook(delivery("s3cret"))).rejects.toThrow("no webhook secret");
    await expect(host("s3cret").readWebhook(delivery("s3cret", "<xml/>"))).rejects.toThrow(
      "not JSON",
    );
  });
});
