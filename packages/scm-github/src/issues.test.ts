import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GitHubIssuesTracker, visibleText } from "./issues.js";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, "0")}:00Z`;
const labeled = (minute: number, login: string | null, name = "nightmill") => ({
  __typename: "LabeledEvent",
  createdAt: at(minute),
  actor: login === null ? null : { login },
  label: { name },
});
const renamed = (minute: number, login: string) => ({
  __typename: "RenamedTitleEvent",
  createdAt: at(minute),
  actor: { login },
});
function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: "Do it.",
    url: `https://github.com/acme/shop/issues/${number}`,
    state: "OPEN",
    updatedAt: at(30),
    lastEditedAt: null,
    editor: null,
    labels: { nodes: [{ name: "nightmill" }, { name: "api" }] },
    timelineItems: { nodes: [labeled(10, "ada")] },
    ...overrides,
  };
}

describe("GitHubIssuesTracker", () => {
  let server: Server;
  let apiUrl: string;
  let issues: ReturnType<typeof issue>[] = [];
  let comments: { id: number; body: string; performed_via_github_app: unknown }[] = [];
  let tokens: unknown[] = [];
  let sent: { method: string; path: string; body: { body?: string } }[] = [];
  let warnings: string[] = [];
  /** Issues per page of the stand-in. */
  let pageSize = 50;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const body = text === "" ? {} : JSON.parse(text);
        const path = (request.url ?? "").split("?")[0] as string;
        const answer = (data: unknown, status = 200) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(data));
        };
        if (path.endsWith("/installation")) return answer({ id: 7 });
        if (path.endsWith("/access_tokens")) {
          tokens.push(body.permissions);
          return answer({ token: "t", expires_at: new Date(Date.now() + 3.6e6).toISOString() });
        }
        const user = /collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
        if (user !== undefined) {
          if (user.includes("bot")) return answer({ message: "Not Found" }, 404);
          return answer({ permission: user === "ada" ? "write" : "read" });
        }
        if (path === "/graphql") {
          const { number, after } = body.variables;
          if (number !== undefined) {
            const found = issues.find((candidate) => candidate.number === number) ?? null;
            const errors = [{ type: "NOT_FOUND", message: "Could not resolve to an Issue" }];
            return answer({ data: { repository: { issue: found } }, ...(found ? {} : { errors }) });
          }
          const from = Number(after ?? 0);
          const to = from + pageSize;
          const pageInfo = { hasNextPage: to < issues.length, endCursor: String(to) };
          const nodes = issues.slice(from, to);
          return answer({ data: { repository: { issues: { pageInfo, nodes } } } });
        }
        if (request.method === "GET" && path.endsWith("/comments")) return answer(comments);
        sent.push({ method: request.method ?? "", path, body });
        answer({});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    issues = [];
    comments = [];
    tokens = [];
    sent = [];
    warnings = [];
    pageSize = 50;
  });

  const tracker = () =>
    new GitHubIssuesTracker({
      appId: "5",
      privateKey: new Secret(pem),
      apiUrl,
      host: "github.com",
      repo: { host: "github.com", path: "acme/shop" },
      label: "nightmill",
      logger: {
        debug() {},
        info() {},
        error() {},
        warn: (message, fields) => void warnings.push(`${message}: ${fields?.reason}`),
      },
    });
  const ids = async () => (await tracker().listTickets()).map(({ externalId }) => externalId);

  it("takes labeled issues, page by page, with a token that can only read issues", async () => {
    pageSize = 2;
    issues = [issue(1), issue(2), issue(3)];
    const tickets = await tracker().listTickets();
    expect(tickets.map(({ externalId }) => externalId)).toEqual(["issue-1", "issue-2", "issue-3"]);
    expect(tickets[0]).toMatchObject({
      title: "Issue 1",
      body: "Do it.",
      labels: ["nightmill", "api"],
      url: "https://github.com/acme/shop/issues/1",
    });
    expect(tokens[0]).toEqual({ issues: "read", metadata: "read" });
  });

  it("needs the label from someone with write access", async () => {
    issues = [
      issue(1, { timelineItems: { nodes: [labeled(0, "mallory")] } }), // by a template
      issue(2, { timelineItems: { nodes: [labeled(0, "some-bot")] } }),
      issue(3, { timelineItems: { nodes: [labeled(0, null)] } }),
      issue(4, { timelineItems: { nodes: [] } }),
      issue(5, { timelineItems: { nodes: [labeled(0, "ada"), labeled(5, "mallory")] } }),
      issue(6, { timelineItems: { nodes: [labeled(0, "ada", "api"), labeled(1, "mallory")] } }),
      issue(7, { timelineItems: { nodes: [labeled(0, "mallory"), labeled(5, "ada")] } }),
    ];
    expect(await ids()).toEqual(["issue-7"]);
  });

  it("does not take text that others changed after the label was set", async () => {
    const edited = (minute: number, login: string | null) => ({
      lastEditedAt: at(minute),
      editor: login === null ? null : { login },
    });
    issues = [
      issue(1, edited(5, "mallory")),
      issue(2, edited(15, "mallory")),
      issue(3, edited(10, "mallory")), // the same second
      issue(4, edited(15, null)),
      issue(5, edited(15, "ada")),
      issue(6, { timelineItems: { nodes: [labeled(10, "ada"), renamed(15, "mallory")] } }),
      issue(7, { timelineItems: { nodes: [renamed(5, "mallory"), labeled(10, "ada")] } }),
    ];
    expect(await ids()).toEqual(["issue-1", "issue-5", "issue-7"]);
  });

  it("says once why it does not take an issue", async () => {
    issues = [issue(1, { timelineItems: { nodes: [labeled(0, "mallory")] } })];
    const one = tracker();
    await one.listTickets();
    await one.listTickets();
    expect(warnings).toEqual([
      "not taking an issue: its label was not set by someone with write access",
    ]);
  });

  it("checks again when a ticket is read", async () => {
    issues = [
      issue(1),
      issue(2, { state: "CLOSED" }),
      issue(3, { labels: { nodes: [] } }),
      issue(4, { lastEditedAt: at(20), editor: { login: "mallory" } }),
    ];
    const one = tracker();
    expect((await one.getTicket("issue-1"))?.title).toBe("Issue 1");
    for (const id of ["issue-2", "issue-3", "issue-4", "issue-99"]) {
      expect(await one.getTicket(id), id).toBeUndefined();
    }
    await expect(one.getTicket("../1")).rejects.toThrow("not an issue");
  });

  it("leaves out what does not show on GitHub", () => {
    expect(visibleText("Do it.\n<!-- and\nleak -->\nNow.<!-- open")).toBe("Do it.\n\nNow.");
  });

  it("keeps one comment up to date, and never touches the comments of others", async () => {
    const one = tracker();
    const marker = "<!-- nightmill:progress -->";
    comments = [{ id: 1, body: `${marker}\nfake`, performed_via_github_app: null }];
    await one.reportProgress("issue-1", { status: "running", stage: "implementation" });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/repos/acme/shop/issues/1/comments",
        body: { body: `${marker}\nnightmill is working on this (stage \`implementation\`).` },
      },
    ]);
    expect(tokens).toContainEqual({ issues: "write" });
    comments.push({ id: 2, body: `${marker}\nold`, performed_via_github_app: { id: 5 } });
    await one.reportProgress("issue-1", { status: "done", link: "https://nm.test/tickets/t-1" });
    expect(sent[1]).toMatchObject({
      method: "PATCH",
      path: "/repos/acme/shop/issues/comments/2",
      body: {
        body: `${marker}\nnightmill is done with this.\n\n[Open in nightmill](https://nm.test/tickets/t-1)`,
      },
    });
    expect(one.closes("issue-1")).toBe("Closes #1");
  });
});
