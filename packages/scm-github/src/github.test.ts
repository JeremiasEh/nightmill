import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { RateLimitedError, Secret } from "@nightmill/sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GitHubAppHost } from "./github.js";
import plugin, { GitHubSettings } from "./plugin.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = createPublicKey(privateKey);

const TOKEN = "ghs_installationtoken123";

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

type Route = (request: Recorded, response: ServerResponse) => void;

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

function pull(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    html_url: `https://github.com/acme/shop/pull/${number}`,
    state: "open",
    merged_at: null,
    title: `PR ${number}`,
    user: { login: "nightmill[bot]" },
    head: {
      ref: `nightmill/t-${number}`,
      sha: "a".repeat(40),
      repo: { full_name: "acme/shop" },
    },
    base: { ref: "main", repo: { full_name: "acme/shop" } },
    ...overrides,
  };
}

describe("GitHubAppHost", () => {
  let server: Server;
  let apiUrl: string;
  const requests: Recorded[] = [];
  let routes: Record<string, Route> = {};
  let now = Date.parse("2026-12-11T10:00:00Z");

  const host = () =>
    new GitHubAppHost({
      appId: "5747059",
      privateKey: new Secret(pem),
      apiUrl,
      host: "github.com",
      now: () => now,
    });
  const repo = { host: "github.com", path: "acme/shop" };

  /** The app's installation and its token, valid for an hour. */
  const appRoutes: Record<string, Route> = {
    "GET /repos/acme/shop/installation": (_request, response) => json(response, 200, { id: 77 }),
    "POST /app/installations/77/access_tokens": (_request, response) =>
      json(response, 201, { token: TOKEN, expires_at: new Date(now + 3600_000).toISOString() }),
  };

  beforeAll(async () => {
    server = createServer((request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const recorded: Recorded = {
          method: request.method ?? "",
          url: request.url ?? "",
          authorization: request.headers.authorization,
          body: text === "" ? undefined : JSON.parse(text),
        };
        requests.push(recorded);
        const path = recorded.url.split("?")[0];
        const route =
          routes[`${recorded.method} ${path}`] ?? appRoutes[`${recorded.method} ${path}`];
        if (route) route(recorded, response);
        else json(response, 404, { message: "Not Found" });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    requests.length = 0;
    routes = {};
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("authenticates as the app with a signed JWT, then asks for a token for one repository", async () => {
    routes["GET /repos/acme/shop"] = (_request, response) =>
      json(response, 200, { default_branch: "trunk" });
    expect(await host().defaultBranch(repo)).toBe("trunk");

    const [installation, token, api] = requests;
    const jwt = installation?.authorization?.replace(/^Bearer /, "") ?? "";
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    const verified = createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    expect(verified).toBe(true);
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims.iss).toBe("5747059");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);

    expect(token?.authorization).toBe(installation?.authorization);
    expect(token?.body).toEqual({
      repositories: ["shop"],
      permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });
    expect(api?.authorization).toBe(`token ${TOKEN}`);
  });

  it("lists the repositories of all installations, with tokens that only read metadata", async () => {
    routes["GET /app/installations"] = (_request, response) =>
      json(response, 200, [{ id: 77 }, { id: 78 }]);
    routes["POST /app/installations/78/access_tokens"] = (_request, response) =>
      json(response, 201, { token: "other", expires_at: new Date(now + 3600_000).toISOString() });
    routes["GET /installation/repositories"] = (request, response) =>
      json(response, 200, {
        repositories:
          request.authorization === `token ${TOKEN}`
            ? [
                { full_name: "acme/shop", private: true, default_branch: "main" },
                { full_name: "acme/old", private: false, default_branch: "main", archived: true },
              ]
            : [{ full_name: "beta/blog", private: false, default_branch: "trunk" }],
      });
    expect(await host().listRepositories()).toEqual([
      { path: "acme/shop", private: true, defaultBranch: "main" },
      { path: "beta/blog", private: false, defaultBranch: "trunk" },
    ]);
    const tokens = requests.filter(({ url }) => url.endsWith("/access_tokens"));
    expect(tokens.map(({ body }) => body)).toEqual([
      { permissions: { metadata: "read" } },
      { permissions: { metadata: "read" } },
    ]);
    expect(requests[0]?.authorization).toMatch(/^Bearer /);
  });

  it("keeps the token until shortly before it expires", async () => {
    routes["GET /repos/acme/shop"] = (_request, response) =>
      json(response, 200, { default_branch: "main" });
    const github = host();
    await github.defaultBranch(repo);
    await github.defaultBranch(repo);
    expect(requests.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(1);
    now += 56 * 60_000;
    await github.defaultBranch(repo);
    expect(requests.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(2);
  });

  it("gives git a URL without credentials and the token in a header", async () => {
    const remote = await host().remote(repo);
    expect(remote.url).toBe("https://github.com/acme/shop.git");
    const authorization = remote.headers.Authorization?.reveal() ?? "";
    expect(Buffer.from(authorization.replace(/^Basic /, ""), "base64").toString()).toBe(
      `x-access-token:${TOKEN}`,
    );
    expect(remote.expiresAt?.getTime()).toBe(now + 3600_000);
    expect(String(remote.headers.Authorization)).not.toContain(TOKEN);
  });

  it("finds, opens, reads and updates pull requests", async () => {
    routes["GET /repos/acme/shop/pulls"] = (request, response) => {
      expect(new URL(request.url, apiUrl).searchParams.get("head")).toBe("acme:nightmill/t-7");
      json(response, 200, [pull(7)]);
    };
    routes["POST /repos/acme/shop/pulls"] = (request, response) =>
      json(response, 201, pull(8, { title: (request.body as { title: string }).title }));
    routes["GET /repos/acme/shop/pulls/9"] = (_request, response) =>
      json(response, 200, pull(9, { state: "closed", merged_at: "2026-12-11T09:00:00Z" }));
    routes["PATCH /repos/acme/shop/pulls/8"] = (request, response) =>
      json(response, 200, pull(8, request.body as Record<string, unknown>));

    const github = host();
    expect(await github.findChangeRequest(repo, "nightmill/t-7")).toMatchObject({
      id: "7",
      state: "open",
    });
    const opened = await github.openChangeRequest(repo, {
      head: "nightmill/t-8",
      base: "main",
      title: "Add X",
      body: "…",
    });
    expect(opened).toMatchObject({ id: "8", number: 8, title: "Add X", base: "main" });
    expect(
      requests.find((r) => r.method === "POST" && r.url === "/repos/acme/shop/pulls")?.body,
    ).toMatchObject({
      draft: false,
      maintainer_can_modify: false,
    });
    expect((await github.getChangeRequest(repo, "9")).state).toBe("merged");
    expect((await github.updateChangeRequest(repo, "8", { title: "Add Y" })).title).toBe("Add Y");
  });

  it("lists open pull requests, and tells which come from forks", async () => {
    const head = { ref: "patch", sha: "b".repeat(40) };
    routes["GET /repos/acme/shop/pulls"] = (_request, response) =>
      json(response, 200, [
        pull(1),
        pull(2, { user: { login: "eve" }, head: { ...head, repo: { full_name: "eve/shop" } } }),
        pull(3, { user: null, head: { ...head, repo: null } }),
      ]);
    expect(await host().listChangeRequests(repo)).toMatchObject([
      { id: "1", author: "nightmill[bot]", fromFork: false },
      { id: "2", author: "eve", fromFork: true },
      { id: "3", author: "ghost", fromFork: true },
    ]);
  });

  it("puts check runs and statuses together, with a token of their own", async () => {
    const sha = "c".repeat(40);
    let runs: unknown[] = [];
    let statuses: unknown[] = [];
    routes[`GET /repos/acme/shop/commits/${sha}/check-runs`] = (_request, response) =>
      json(response, 200, { total_count: runs.length, check_runs: runs });
    routes[`GET /repos/acme/shop/commits/${sha}/status`] = (_request, response) =>
      json(response, 200, { state: "x", statuses });
    const github = host();
    const run = (name: string, status: string, conclusion: string | null) => ({
      name,
      status,
      conclusion,
      html_url: `https://ci/${name}`,
      output: { title: "2 tests failed", summary: null },
    });
    expect((await github.checks(repo, sha)).state).toBe("none");
    expect(requests.find((r) => r.url.endsWith("/access_tokens"))?.body).toMatchObject({
      permissions: { checks: "read", statuses: "read" },
    });
    runs = [run("test", "completed", "failure"), run("lint", "in_progress", null)];
    expect((await github.checks(repo, sha)).state).toBe("pending");
    runs = [run("test", "completed", "failure"), run("lint", "completed", "skipped")];
    statuses = [{ context: "ci/e2e", state: "error", target_url: null, description: null }];
    expect(await github.checks(repo, sha)).toEqual({
      state: "failed",
      failures: [
        { name: "test", url: "https://ci/test", summary: "2 tests failed" },
        { name: "ci/e2e" },
      ],
    });
    runs = [run("test", "completed", "success")];
    statuses = [];
    expect((await github.checks(repo, sha)).state).toBe("passed");
  });

  it("reports a check as a commit status", async () => {
    const sha = "c".repeat(40);
    routes[`POST /repos/acme/shop/statuses/${sha}`] = (_request, response) =>
      json(response, 201, {});
    await host().reportCheck(repo, sha, {
      name: "nightmill/e2e",
      state: "passed",
      description: "x".repeat(200),
      url: "https://nightmill.example.com/tickets/1",
    });
    expect(requests.at(-2)?.body).toMatchObject({ permissions: { statuses: "write" } });
    expect(requests.at(-1)?.body).toEqual({
      state: "success",
      context: "nightmill/e2e",
      description: "x".repeat(140),
      target_url: "https://nightmill.example.com/tickets/1",
    });
  });

  it("starts a workflow with a token that may only do that, and follows its run", async () => {
    const run = (id: number, status: string, conclusion: string | null) => ({
      id,
      html_url: `https://github.com/acme/shop/actions/runs/${id}`,
      status,
      conclusion,
      created_at: new Date().toISOString(),
    });
    routes["POST /repos/acme/shop/actions/workflows/deploy.yml/dispatches"] = (
      _request,
      response,
    ) => json(response, 200, { workflow_run_id: 9 });
    routes["GET /repos/acme/shop/actions/runs/9"] = (_request, response) =>
      json(response, 200, run(9, "queued", null));
    const started = await host().startPipeline(repo, {
      workflow: "deploy.yml",
      ref: "nightmill/sh-1",
      inputs: { environment: "staging" },
    });
    expect(started).toEqual({
      id: "9",
      url: "https://github.com/acme/shop/actions/runs/9",
      state: "queued",
    });
    const dispatch = requests.find((r) => r.url.endsWith("/dispatches"));
    expect(dispatch?.body).toEqual({
      ref: "nightmill/sh-1",
      inputs: { environment: "staging" },
      return_run_details: true,
    });
    const tokens = requests.filter(({ url }) => url.endsWith("/access_tokens"));
    expect(tokens.at(-1)?.body).toMatchObject({ permissions: { actions: "write" } });

    // Where GitHub names no run, it is the newest of that workflow and ref.
    routes["POST /repos/acme/shop/actions/workflows/deploy.yml/dispatches"] = (
      _request,
      response,
    ) => {
      response.writeHead(204).end();
    };
    routes["GET /repos/acme/shop/actions/workflows/deploy.yml/runs"] = (_request, response) =>
      json(response, 200, { workflow_runs: [run(10, "in_progress", null)] });
    expect(
      await host().startPipeline(repo, { workflow: "deploy.yml", ref: "main", inputs: {} }),
    ).toMatchObject({ id: "10", state: "running" });
    expect(requests.at(-1)?.url).toContain("event=workflow_dispatch&branch=main");

    routes["GET /repos/acme/shop/actions/runs/9"] = (_request, response) =>
      json(response, 200, run(9, "completed", "failure"));
    expect((await host().pipeline(repo, "9")).state).toBe("failed");
    await expect(
      host().startPipeline(repo, { workflow: "../x.yml", ref: "main", inputs: {} }),
    ).rejects.toThrow("not a workflow");
    await expect(host().pipeline(repo, "9/../../x")).rejects.toThrow("not a workflow run");
  });

  it("tells when GitHub asks to wait, for its primary and secondary limits", async () => {
    routes["GET /repos/acme/shop/pulls"] = (_request, response) =>
      json(
        response,
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600),
        },
      );
    const error = await host()
      .listChangeRequests(repo)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).until.getTime()).toBeGreaterThan(Date.now() + 500_000);
    routes["GET /repos/acme/shop/pulls"] = (_request, response) =>
      json(
        response,
        403,
        { message: "You have exceeded a secondary rate limit" },
        {
          "retry-after": "60",
        },
      );
    await expect(host().listChangeRequests(repo)).rejects.toBeInstanceOf(RateLimitedError);
    // Not allowed is not the same.
    routes["GET /repos/acme/shop/pulls"] = (_request, response) =>
      json(
        response,
        403,
        { message: "Resource not accessible by integration" },
        {
          "x-ratelimit-remaining": "4999",
        },
      );
    await expect(host().listChangeRequests(repo)).rejects.not.toBeInstanceOf(RateLimitedError);
  });

  it("merges only the commit it is told to, and says why GitHub refuses", async () => {
    const sha = "c".repeat(40);
    const merge = () => host().mergeChangeRequest(repo, "7", { sha, method: "squash" });
    const answer = (status: number, message: string) => {
      routes["PUT /repos/acme/shop/pulls/7/merge"] = (_request, response) =>
        json(response, status, { message });
    };
    answer(200, "merged");
    expect(await merge()).toEqual({ merged: true });
    expect(requests.at(-1)?.body).toEqual({ sha, merge_method: "squash" });

    answer(405, "At least 1 approving review is required by reviewers with write access.");
    expect(await merge()).toEqual({
      merged: false,
      reason:
        "GitHub says: At least 1 approving review is required by reviewers with write access.",
      retry: false,
    });
    answer(409, "Head branch was modified. Review and try the merge again.");
    expect(await merge()).toMatchObject({ merged: false, retry: true });
    answer(405, 'Required status check "e2e" is expected.');
    expect(await merge()).toMatchObject({ merged: false, retry: true });
    answer(500, "Oops");
    await expect(merge()).rejects.toThrow("Oops");
  });

  it("says which permissions the app lacks", async () => {
    routes["POST /app/installations/77/access_tokens"] = (_request, response) =>
      json(response, 422, { message: "The permissions requested are not granted" });
    await expect(host().checks(repo, "c".repeat(40))).rejects.toThrow(
      "the GitHub App needs these permissions: checks: read, statuses: read",
    );
  });

  it("answers no pull request when none is open for the branch", async () => {
    routes["GET /repos/acme/shop/pulls"] = (_request, response) => json(response, 200, []);
    expect(await host().findChangeRequest(repo, "nightmill/t-1")).toBeUndefined();
  });

  it("lists submitted reviews with their comments, across pages, oldest first", async () => {
    routes["GET /repos/acme/shop/pulls/5/reviews"] = (request, response) => {
      const page = new URL(request.url, apiUrl).searchParams.get("page");
      if (page === null) {
        json(
          response,
          200,
          [
            {
              id: 2,
              user: { login: "bob" },
              state: "CHANGES_REQUESTED",
              body: "Please fix",
              commit_id: "c2",
              submitted_at: "2026-12-11T09:30:00Z",
            },
            {
              id: 3,
              user: { login: "carol" },
              state: "PENDING",
              body: "",
              commit_id: "c2",
              submitted_at: null,
            },
          ],
          { link: `<${apiUrl}/repos/acme/shop/pulls/5/reviews?per_page=100&page=2>; rel="next"` },
        );
      } else {
        json(response, 200, [
          {
            id: 1,
            user: { login: "alice" },
            state: "COMMENTED",
            body: "",
            commit_id: "c1",
            submitted_at: "2026-12-11T09:00:00Z",
          },
          {
            id: 4,
            user: null,
            state: "DISMISSED",
            body: "",
            commit_id: "c1",
            submitted_at: "2026-12-11T09:10:00Z",
          },
        ]);
      }
    };
    routes["GET /repos/acme/shop/pulls/5/comments"] = (_request, response) =>
      json(response, 200, [
        {
          pull_request_review_id: 2,
          user: { login: "bob" },
          body: "Return 204.",
          path: "src/a.ts",
          line: 3,
          original_line: 3,
          html_url: "u1",
        },
        {
          pull_request_review_id: 2,
          user: { login: "bob" },
          body: "Outdated.",
          path: "src/b.ts",
          line: null,
          original_line: 9,
          html_url: "u2",
        },
        {
          pull_request_review_id: 99,
          user: { login: "dave" },
          body: "Other review",
          path: "x",
          line: 1,
          original_line: 1,
          html_url: "u3",
        },
      ]);

    const permission =
      (value: string): Route =>
      (_request, response) =>
        json(response, 200, { permission: value });
    routes["GET /repos/acme/shop/collaborators/alice/permission"] = permission("read");
    routes["GET /repos/acme/shop/collaborators/bob/permission"] = permission("write");
    // The conversation: a person's comment counts, an app's (nightmill's own) does not.
    routes["GET /repos/acme/shop/issues/5/comments"] = (_request, response) =>
      json(response, 200, [
        {
          id: 7,
          user: { login: "bob", type: "User" },
          body: "/nightmill Use 204.",
          created_at: "2026-12-11T10:00:00Z",
        },
        {
          id: 8,
          user: { login: "nightmill[bot]", type: "Bot" },
          body: "Reworked.",
          created_at: "2026-12-11T10:05:00Z",
        },
      ]);

    const reviews = await host().listReviews(repo, "5");
    expect(reviews.map((review) => [review.author, review.verdict])).toEqual([
      ["alice", "commented"],
      ["bob", "changes_requested"],
      ["bob", "commented"],
    ]);
    expect(reviews.map((review) => review.canWrite)).toEqual([false, true, true]);
    // Not about a commit, so it never decides a gate.
    expect(reviews[2]).toMatchObject({
      id: "comment-7",
      body: "/nightmill Use 204.",
      commitSha: "",
    });
    expect(reviews[1]?.comments).toEqual([
      { author: "bob", body: "Return 204.", path: "src/a.ts", line: 3, url: "u1" },
      { author: "bob", body: "Outdated.", path: "src/b.ts", line: 9, url: "u2" },
    ]);
    expect(reviews[1]).toMatchObject({ body: "Please fix", commitSha: "c2" });
  });

  it("does not follow a pagination link to another host, which would get the token", async () => {
    routes["GET /repos/acme/shop/pulls/5/reviews"] = (_request, response) =>
      json(response, 200, [], { link: '<https://evil.example/steal?page=2>; rel="next"' });
    routes["GET /repos/acme/shop/pulls/5/comments"] = (_request, response) =>
      json(response, 200, []);
    routes["GET /repos/acme/shop/issues/5/comments"] = (_request, response) =>
      json(response, 200, []);
    await expect(host().listReviews(repo, "5")).rejects.toThrow(/another host/);
  });

  it("comments on the pull request's conversation", async () => {
    routes["POST /repos/acme/shop/issues/5/comments"] = (_request, response) =>
      json(response, 201, {});
    await host().comment(repo, "5", "Reworked.");
    expect(requests.at(-1)?.body).toEqual({ body: "Reworked." });
  });

  it("reports errors with GitHub's message and without the token", async () => {
    routes["POST /repos/acme/shop/pulls"] = (_request, response) =>
      json(response, 422, { message: "A pull request already exists" });
    const error = (await host()
      .openChangeRequest(repo, { head: "x", base: "main", title: "t", body: "" })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(
      "GitHub: POST /repos/acme/shop/pulls: A pull request already exists (HTTP 422)",
    );
    expect(error.message).not.toContain(TOKEN);
  });

  it("refuses repositories of other hosts and malformed paths or ids", async () => {
    const github = host();
    await expect(github.defaultBranch({ host: "gitlab.com", path: "acme/shop" })).rejects.toThrow(
      /serves github.com/,
    );
    await expect(
      github.defaultBranch({ host: "github.com", path: "acme/../admin" }),
    ).rejects.toThrow(/repository path/);
    await expect(
      github.defaultBranch({ host: "github.com", path: "acme/shop/extra" }),
    ).rejects.toThrow(/repository path/);
    await expect(github.getChangeRequest(repo, "5/../../x")).rejects.toThrow(/not a pull request/);
    expect(requests).toHaveLength(0);
  });
});

describe("the github plugin", () => {
  it("requires https and a well-formed app id", () => {
    expect(GitHubSettings.parse({ appId: "5747059" })).toEqual({
      appId: "5747059",
      apiUrl: "https://api.github.com",
      host: "github.com",
    });
    expect(() => GitHubSettings.parse({ appId: "1", apiUrl: "http://api.github.com" })).toThrow();
    expect(() => GitHubSettings.parse({ appId: "1/../x" })).toThrow();
    expect(() => GitHubSettings.parse({ appId: "1", token: "x" })).toThrow();
  });

  it("reads the private key from the plugin's secrets", async () => {
    const asked: string[] = [];
    const host = await plugin.create(
      { appId: "1" },
      {
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        secret: async (name) => {
          asked.push(name);
          return new Secret(pem);
        },
      },
    );
    expect(host).toBeInstanceOf(GitHubAppHost);
    expect(asked).toEqual(["private_key"]);
  });
});
