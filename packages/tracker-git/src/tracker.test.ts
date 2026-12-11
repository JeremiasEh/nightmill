import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Logger, PluginRegistry } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import gitTracker from "./plugin.js";
import { DirectorySource, GitTreeSource } from "./source.js";
import { parseTicketFile } from "./ticket-file.js";
import { GitTracker } from "./tracker.js";

const ticket = (frontmatter: string, body = "Body.") => `---\n${frontmatter}\n---\n${body}\n`;

describe("parseTicketFile", () => {
  it("reads frontmatter and body", () => {
    expect(
      parseTicketFile(
        "0001-health.md",
        ticket("title: Add a health endpoint\nlabels: [api, small]", "\nIt returns 200.\n"),
      ),
    ).toEqual({
      id: "0001-health",
      title: "Add a health endpoint",
      state: "open",
      labels: ["api", "small"],
      body: "It returns 200.",
    });
  });

  it("accepts Windows line endings and an empty body", () => {
    expect(parseTicketFile("a.md", "---\r\ntitle: T\r\nstate: draft\r\n---\r\n")).toMatchObject({
      title: "T",
      state: "draft",
      body: "",
    });
  });

  it.each([
    ["Upper.md", ticket("title: T"), "file name"],
    ["a b.md", ticket("title: T"), "file name"],
    ["a.txt", ticket("title: T"), "`.md`"],
    ["a.md", "title: T\n", "frontmatter between"],
    ["a.md", ticket("labels: []"), "title"],
    ["a.md", ticket("title: T\nstate: done"), "state"],
    ["a.md", ticket("title: T\nowner: me"), "owner"],
    ["a.md", ticket("title: T\ntitle: U"), "invalid frontmatter"],
    ["a.md", ticket("title: [unclosed"), "invalid frontmatter"],
  ])("refuses %s with %j", (file, text, message) => {
    expect(() => parseTicketFile(file, text)).toThrow(message);
  });
});

function quietLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    debug() {},
    info() {},
    warn: (message, fields) => warnings.push(`${message} ${JSON.stringify(fields)}`),
    error() {},
  };
}

describe("GitTracker", () => {
  let root: string;
  let checkout: string;
  let mirror: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@invalid", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "nightmill-tracker-"));
    checkout = join(root, "checkout");
    const tickets = join(checkout, ".nightmill", "tickets");
    mkdirSync(tickets, { recursive: true });
    git(checkout, "init", "--quiet", "--initial-branch", "main");
    writeFileSync(join(tickets, "0002-second.md"), ticket("title: Second", "Do B."));
    writeFileSync(join(tickets, "0001-first.md"), ticket("title: First\nlabels: [api]", "Do A."));
    writeFileSync(join(tickets, "0003-draft.md"), ticket("title: Later\nstate: draft"));
    writeFileSync(join(tickets, "0004-closed.md"), ticket("title: Done\nstate: closed"));
    writeFileSync(join(tickets, "0005-broken.md"), "no frontmatter");
    writeFileSync(join(tickets, "0006-huge.md"), ticket("title: Huge", "x".repeat(5000)));
    writeFileSync(join(tickets, "README.txt"), "not a ticket");
    symlinkSync("/etc/passwd", join(tickets, "0007-link.md"));
    mkdirSync(join(tickets, "0008-dir.md"));
    writeFileSync(join(tickets, "0008-dir.md", "x"), "");
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "-m", "Tickets");
    // A later change on another branch is not seen when reading `main`.
    git(checkout, "checkout", "--quiet", "-b", "other");
    writeFileSync(join(tickets, "0009-other.md"), ticket("title: Other"));
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "-m", "Other");
    git(checkout, "checkout", "--quiet", "main");
    mirror = join(root, "mirror.git");
    git(root, "clone", "--quiet", "--mirror", checkout, mirror);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const sources = {
    git: () =>
      new GitTreeSource({
        gitDir: mirror,
        ref: "main",
        directory: ".nightmill/tickets",
        maxBytes: 1024,
      }),
    directory: () => new DirectorySource(join(checkout, ".nightmill", "tickets"), 1024),
  };

  describe.each(Object.entries(sources))("from a %s source", (_, source) => {
    it("lists open tickets in order and skips the rest with a warning", async () => {
      const logger = quietLogger();
      const tracker = new GitTracker({
        source: source(),
        maxTickets: 100,
        logger,
        browseUrl: "https://github.com/acme/shop/blob/main/.nightmill/tickets/",
      });
      expect(await tracker.listTickets()).toEqual([
        {
          externalId: "0001-first",
          title: "First",
          body: "Do A.",
          labels: ["api"],
          url: "https://github.com/acme/shop/blob/main/.nightmill/tickets/0001-first.md",
        },
        {
          externalId: "0002-second",
          title: "Second",
          body: "Do B.",
          labels: [],
          url: "https://github.com/acme/shop/blob/main/.nightmill/tickets/0002-second.md",
        },
      ]);
      expect(logger.warnings.join("\n")).toMatch(/0005-broken\.md/);
      expect(logger.warnings.join("\n")).toMatch(/0006-huge\.md/);
    });

    it("gets a ticket in any state, but nothing else", async () => {
      const tracker = new GitTracker({ source: source(), maxTickets: 100, logger: quietLogger() });
      expect((await tracker.getTicket("0003-draft"))?.title).toBe("Later");
      expect(await tracker.getTicket("0009-other")).toBeUndefined();
      expect(await tracker.getTicket("../0001-first")).toBeUndefined();
      expect(await tracker.getTicket("0007-link")).toBeUndefined();
      expect(await tracker.getTicket("missing")).toBeUndefined();
    });
  });

  it.each(Object.entries(sources))(
    "reads only regular files from a %s source, never what a symlink points to",
    async (_, source) => {
      const names = await source().list();
      expect(names).not.toContain("0007-link.md");
      expect(names).not.toContain("0008-dir.md");
      expect(String(await source().read("0007-link.md"))).not.toContain("root:");
    },
  );

  it("finds nothing when the directory or ref has no tickets", async () => {
    const empty = new GitTreeSource({
      gitDir: mirror,
      ref: "main",
      directory: "nope",
      maxBytes: 9,
    });
    expect(await empty.list()).toEqual([]);
    expect(await new DirectorySource(join(root, "nope"), 9).list()).toEqual([]);
  });

  it("refuses refs that could be options or ranges", () => {
    for (const ref of ["--output=/tmp/x", "main..other", "", "a b"]) {
      expect(() => new GitTreeSource({ gitDir: mirror, ref, directory: "d", maxBytes: 9 })).toThrow(
        /invalid ref/,
      );
    }
  });

  it("caps the number of tickets read", async () => {
    const logger = quietLogger();
    const tracker = new GitTracker({ source: sources.git(), maxTickets: 1, logger });
    expect((await tracker.listTickets()).map((t) => t.externalId)).toEqual(["0001-first"]);
    expect(logger.warnings[0]).toMatch(/too many ticket files/);
  });

  it("writes nothing back", async () => {
    const tracker = new GitTracker({ source: sources.git(), maxTickets: 9, logger: quietLogger() });
    await tracker.reportProgress("0001-first", { status: "running", stage: "implement" });
    await tracker.comment("0001-first", "hello");
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });

  it("is the `git` tracker plugin", async () => {
    const registry = new PluginRegistry();
    registry.register(gitTracker);
    const context = {
      logger: quietLogger(),
      secret: async () => {
        throw new Error("none");
      },
    };
    const fromGit = await registry
      .get("tracker", "git")
      .create({ repository: mirror, ref: "main" }, context);
    // The default size limit admits the 5 KB ticket.
    expect((await fromGit.listTickets()).map((t) => t.externalId)).toEqual([
      "0001-first",
      "0002-second",
      "0006-huge",
    ]);
    const fromDirectory = await registry
      .get("tracker", "git")
      .create({ repository: checkout, mode: "directory" }, context);
    expect((await fromDirectory.listTickets()).length).toBe(3);
    await expect(
      registry.get("tracker", "git").create({ repository: mirror, ref: "--x" }, context),
    ).rejects.toThrow(/invalid ref/);
  });
});
