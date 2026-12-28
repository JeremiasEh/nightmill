import { createHmac } from "node:crypto";
import { Secret, WebhookRefused } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { BitbucketHost, checkKey } from "./bitbucket.js";
import bitbucket from "./plugin.js";
import { readBitbucketDelivery } from "./webhook.js";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const BOT = { account_id: "bot", nickname: "nightmill-bot", display_name: "nightmill" };
const ALICE = { account_id: "a1", nickname: "alice", display_name: "Alice" };
const BOB = { account_id: "b2", nickname: "bob", display_name: "Bob" };
const GUEST = { account_id: "g3", nickname: "guest", display_name: "Guest" };
const PERMISSIONS: Record<string, string> = { a1: "admin", b2: "write", g3: "read" };
const repo = { host: "bitbucket.org", path: "acme/shop" };
const API = "https://api.bitbucket.org/2.0";
const REPO = "/2.0/repositories/acme/shop";

type Handler = (request: { method: string; path: string; body: unknown }) => unknown;

/** Bitbucket's REST API 2.0: answers by method and path, and records what it was asked. */
function fakeBitbucket(routes: Record<string, unknown | Handler>, admin = true) {
  const requests: { method: string; path: string; body: unknown; auth: string }[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const { pathname, search, searchParams } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization);
    requests.push({ method, path: `${pathname}${search}`, body, auth });
    const permission = new RegExp(`^${REPO}/permissions-config/users/(\\w+)$`).exec(pathname);
    if (permission) {
      if (!admin) return Response.json({ error: { message: "forbidden" } }, { status: 403 });
      const level = PERMISSIONS[permission[1] as string];
      return level ? Response.json({ permission: level }) : Response.json({}, { status: 404 });
    }
    const commit = new RegExp(`^${REPO}/commit/([0-9a-f]{12})$`).exec(pathname);
    if (commit && method === "GET") {
      const short = commit[1] as string;
      return Response.json({ hash: short[0]?.repeat(40) });
    }
    if (pathname === "/2.0/user") return Response.json(BOT);
    const route = routes[`${method} ${pathname}`];
    if (route === undefined) {
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    const answer =
      typeof route === "function" ? (route as Handler)({ method, path: pathname, body }) : route;
    if (answer instanceof Response) return answer;
    // Two items a page, to see that every page is read.
    if (Array.isArray(answer) && method === "GET") {
      const page = Number(searchParams.get("page") ?? "1");
      const values = answer.slice((page - 1) * 2, page * 2);
      const next = new URL(String(url));
      next.searchParams.set("page", String(page + 1));
      return Response.json({ values, ...(page * 2 < answer.length ? { next: String(next) } : {}) });
    }
    return Response.json(answer ?? {});
  }) as typeof fetch;
  return { fake, requests };
}

const host = (routes: Record<string, unknown | Handler>, admin = true) => {
  const api = fakeBitbucket(routes, admin);
  return {
    ...api,
    host: new BitbucketHost({ token: new Secret("bb-token"), fetch: api.fake }),
  };
};

const pullRequest = (changes: object = {}) => ({
  id: 7,
  title: "Add a cart",
  description: "",
  state: "OPEN",
  source: {
    branch: { name: "nightmill/shop-1" },
    commit: { hash: "bbbbbbbbbbbb" },
    repository: { full_name: "acme/shop" },
  },
  destination: { branch: { name: "main" }, repository: { full_name: "acme/shop" } },
  author: BOT,
  links: { html: { href: "https://bitbucket.org/acme/shop/pull-requests/7" } },
  participants: [],
  ...changes,
});

describe("Bitbucket's change requests", () => {
  it("clones with the token, which never shows in the address", async () => {
    const { host: bb } = host({});
    const remote = await bb.remote(repo);
    expect(remote.url).toBe("https://bitbucket.org/acme/shop.git");
    expect(remote.headers.Authorization?.reveal()).toBe(
      `Basic ${Buffer.from("x-token-auth:bb-token").toString("base64")}`,
    );
    await expect(bb.remote({ host: "github.com", path: "acme/shop" })).rejects.toThrow(
      "not on bitbucket.org",
    );
    await expect(bb.remote({ ...repo, path: "acme/../shop" })).rejects.toThrow("not a Bitbucket");
  });

  it("opens, finds and lists pull requests, with full commit ids", async () => {
    const { host: bb, requests } = host({
      [`POST ${REPO}/pullrequests`]: pullRequest({ draft: true }),
      [`GET ${REPO}/pullrequests`]: [
        pullRequest({
          id: 3,
          source: { ...pullRequest().source, repository: { full_name: "eve/shop" } },
        }),
        pullRequest(),
      ],
    });
    const opened = await bb.openChangeRequest(repo, {
      head: "nightmill/shop-1",
      base: "main",
      title: "Add a cart",
      body: "Closes shop-1",
      draft: true,
    });
    expect(opened).toEqual({
      id: "7",
      number: 7,
      url: "https://bitbucket.org/acme/shop/pull-requests/7",
      state: "open",
      title: "Add a cart",
      head: "nightmill/shop-1",
      base: "main",
      headSha: SHA2,
      author: "nightmill-bot",
      fromFork: false,
    });
    expect(requests[0]?.body).toEqual({
      title: "Add a cart",
      description: "Closes shop-1",
      source: { branch: { name: "nightmill/shop-1" } },
      destination: { branch: { name: "main" } },
      close_source_branch: false,
      draft: true,
    });
    expect(requests[0]?.auth).toBe("Bearer bb-token");
    // Not the one from a fork.
    expect((await bb.findChangeRequest(repo, "nightmill/shop-1"))?.id).toBe("7");
    const asked = requests.find(({ path }) => path.includes("q="))?.path ?? "";
    expect(new URL(`${API}${asked}`).searchParams.get("q")).toBe(
      'source.branch.name = "nightmill/shop-1"',
    );
    expect((await bb.listChangeRequests(repo)).map(({ fromFork }) => fromFork)).toEqual([
      true,
      false,
    ]);
  });

  it("runs a custom pipeline at a branch with variables, and follows it", async () => {
    const uuid = "{0b5a1f2c-3d4e-4f60-8a9b-0c1d2e3f4a5b}";
    const { host: bb, requests } = host({
      [`POST ${REPO}/pipelines/`]: { uuid, build_number: 12, state: { name: "PENDING" } },
      [`GET ${REPO}/pipelines/${encodeURIComponent(uuid)}`]: {
        uuid,
        build_number: 12,
        state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
      },
    });
    const started = await bb.startPipeline(repo, {
      workflow: "deploy-production",
      ref: "main",
      inputs: { ENVIRONMENT: "production" },
    });
    expect(started).toEqual({
      id: uuid,
      url: "https://bitbucket.org/acme/shop/pipelines/results/12",
      state: "queued",
    });
    expect(requests[0]?.body).toEqual({
      target: {
        type: "pipeline_ref_target",
        ref_type: "branch",
        ref_name: "main",
        selector: { type: "custom", pattern: "deploy-production" },
      },
      variables: [{ key: "ENVIRONMENT", value: "production" }],
    });
    expect((await bb.pipeline(repo, uuid)).state).toBe("succeeded");
    await expect(bb.pipeline(repo, "12")).rejects.toThrow("not a pipeline");
    await expect(bb.startPipeline(repo, { ref: "main", inputs: {} })).rejects.toThrow(
      "not a custom pipeline",
    );
  });

  it("reads and reports build statuses", async () => {
    const statuses = [
      { key: "build", name: "Build", state: "SUCCESSFUL" },
      { key: "lint", state: "FAILED", url: "https://ci.example.com/2", description: "2 errors" },
    ];
    const { host: bb, requests } = host({
      [`GET ${REPO}/commit/${SHA1}/statuses`]: statuses,
      [`GET ${REPO}/commit/${SHA2}/statuses`]: [{ key: "build", state: "INPROGRESS" }],
      [`POST ${REPO}/commit/${SHA1}/statuses/build`]: {},
    });
    expect(await bb.checks(repo, SHA1)).toEqual({
      state: "failed",
      failures: [{ name: "lint", url: "https://ci.example.com/2", summary: "2 errors" }],
    });
    expect((await bb.checks(repo, SHA2)).state).toBe("pending");
    await bb.reportCheck(repo, SHA1, {
      name: "nightmill/review",
      state: "passed",
      description: "ok",
    });
    expect(requests.at(-1)?.body).toEqual({
      key: "nightmill-review",
      name: "nightmill/review",
      state: "SUCCESSFUL",
      description: "ok",
      url: `https://bitbucket.org/acme/shop/commits/${SHA1}`,
    });
    expect(checkKey("x".repeat(60))).toHaveLength(40);
    await expect(bb.checks(repo, "main")).rejects.toThrow("not a commit id");
  });

  it("merges only the commit it was told, as the repository lets it", async () => {
    let merged: unknown;
    const { host: bb } = host({
      [`GET ${REPO}/pullrequests/7`]: pullRequest(),
      [`GET ${REPO}/pullrequests/8`]: pullRequest({ id: 8, state: "MERGED" }),
      [`POST ${REPO}/pullrequests/7/merge`]: ({ body }: { body: unknown }) => {
        merged = body;
        return {};
      },
      [`GET ${REPO}/pullrequests/9`]: pullRequest({ id: 9 }),
      [`POST ${REPO}/pullrequests/9/merge`]: Response.json(
        { error: { message: "You can't merge until you resolve all merge checks." } },
        { status: 555 },
      ),
    });
    expect(await bb.mergeChangeRequest(repo, "7", { sha: SHA1, method: "merge" })).toEqual({
      merged: false,
      reason: "the pull request has new commits",
      retry: false,
    });
    expect(await bb.mergeChangeRequest(repo, "7", { sha: SHA2, method: "squash" })).toEqual({
      merged: true,
    });
    expect(merged).toEqual({ merge_strategy: "squash", close_source_branch: false });
    // Merged in the background after an earlier try.
    expect(await bb.mergeChangeRequest(repo, "8", { sha: SHA2, method: "merge" })).toEqual({
      merged: true,
    });
    expect(await bb.mergeChangeRequest(repo, "9", { sha: SHA2, method: "merge" })).toEqual({
      merged: false,
      reason: "Bitbucket says: You can't merge until you resolve all merge checks.",
      retry: false,
    });
  });

  it("makes reviews of approvals, requested changes and comments, on the commit of their time", async () => {
    const participants = [
      { user: ALICE, approved: true, state: "approved", participated_on: "2026-01-01T12:00:00Z" },
      {
        user: BOB,
        approved: false,
        state: "changes_requested",
        participated_on: "2026-01-01T10:30:00Z",
      },
      { user: GUEST, approved: true, state: "approved", participated_on: "2026-01-01T12:30:00Z" },
    ];
    const comments = [
      {
        id: 1,
        content: { raw: "Looks odd." },
        user: BOB,
        created_on: "2026-01-01T10:20:00Z",
        inline: { path: "src/cart.ts", to: 12 },
      },
      {
        id: 2,
        content: { raw: "In general fine." },
        user: BOB,
        created_on: "2026-01-01T10:25:00Z",
      },
      { id: 3, content: { raw: "nightmill's own" }, user: BOT, created_on: "2026-01-01T10:26:00Z" },
      {
        id: 4,
        content: { raw: "gone" },
        user: BOB,
        created_on: "2026-01-01T10:27:00Z",
        deleted: true,
      },
    ];
    const activity = [
      { update: { date: "2026-01-01T11:00:00Z", source: { commit: { hash: "bbbbbbbbbbbb" } } } },
      { update: { date: "2026-01-01T10:00:00Z", source: { commit: { hash: "aaaaaaaaaaaa" } } } },
      { approval: { date: "2026-01-01T12:00:00Z", user: ALICE } },
    ];
    const routes = {
      [`GET ${REPO}/pullrequests/7`]: pullRequest({ participants }),
      [`GET ${REPO}/pullrequests/7/comments`]: comments,
      [`GET ${REPO}/pullrequests/7/activity`]: activity,
    };
    const reviews = await host(routes).host.listReviews(repo, "7");
    expect(
      reviews.map(({ author, verdict, commitSha, canWrite, body, comments: inline }) => ({
        author,
        verdict,
        commit: commitSha[0],
        canWrite,
        body,
        inline: inline.map(({ path, line }) => `${path}:${line}`),
      })),
    ).toEqual([
      {
        author: "bob",
        verdict: "commented",
        commit: "a",
        canWrite: true,
        body: "",
        inline: ["src/cart.ts:12"],
      },
      {
        author: "bob",
        verdict: "commented",
        commit: "a",
        canWrite: true,
        body: "In general fine.",
        inline: [],
      },
      {
        author: "bob",
        verdict: "changes_requested",
        commit: "a",
        canWrite: true,
        body: "",
        inline: [],
      },
      { author: "alice", verdict: "approved", commit: "b", canWrite: true, body: "", inline: [] },
      { author: "guest", verdict: "approved", commit: "b", canWrite: false, body: "", inline: [] },
    ]);
    // Without admin rights the token cannot tell who may write: nobody counts as such.
    const blind = await host(routes, false).host.listReviews(repo, "7");
    expect(blind.every(({ canWrite }) => !canWrite)).toBe(true);
  });

  it("comments, updates and needs the token", async () => {
    const { host: bb, requests } = host({
      [`POST ${REPO}/pullrequests/7/comments`]: {},
      [`GET ${REPO}/pullrequests/7`]: pullRequest(),
      [`PUT ${REPO}/pullrequests/7`]: pullRequest({ title: "Add a basket" }),
      [`GET ${REPO}`]: { mainbranch: { name: "trunk" } },
    });
    await bb.comment(repo, "7", "Ready for review.");
    expect(requests[0]?.body).toEqual({ content: { raw: "Ready for review." } });
    expect((await bb.updateChangeRequest(repo, "7", { body: "New text" })).title).toBe(
      "Add a basket",
    );
    expect(requests.find(({ method }) => method === "PUT")?.body).toEqual({
      title: "Add a cart",
      description: "New text",
    });
    expect(await bb.defaultBranch(repo)).toBe("trunk");
    await expect(bb.comment(repo, "7; rm", "x")).rejects.toThrow("not a pull request");
    await expect(
      bitbucket.create({}, { secret: async () => new Secret("t"), logger: console } as never),
    ).resolves.toBeInstanceOf(BitbucketHost);
    await expect(bitbucket.create({ url: "x" }, {} as never)).rejects.toThrow();
  });
});

describe("Bitbucket's webhooks", () => {
  const body = Buffer.from(JSON.stringify({ repository: { full_name: "acme/shop" } }));
  const sign = (key: string) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;

  it("names the repository of a signed delivery, and refuses others", () => {
    const secret = new Secret("hook-secret");
    expect(
      readBitbucketDelivery({ headers: { "x-hub-signature": sign("hook-secret") }, body }, secret),
    ).toEqual({
      repos: [{ host: "bitbucket.org", path: "acme/shop" }],
    });
    for (const headers of [{ "x-hub-signature": sign("other") }, {}]) {
      expect(() => readBitbucketDelivery({ headers, body }, secret)).toThrow(WebhookRefused);
    }
    expect(() =>
      readBitbucketDelivery({ headers: { "x-hub-signature": sign("") }, body }, new Secret(" ")),
    ).toThrow("empty");
  });
});
