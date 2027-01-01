import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Api } from "./api.js";
import {
  answer,
  autonomy,
  type Context,
  canonicalJson,
  checkEvidence,
  costs,
  decide,
  delivery,
  failure,
  findTicket,
  followUps,
  giveBack,
  logs,
  readiness,
  resume,
  show,
  startTask,
  stop,
  stops,
  take,
  tasks,
  tickets,
  UsageError,
} from "./commands.js";
import { loadConfig, normalizeUrl, saveConfig, target } from "./config.js";
import { json, painter, printable } from "./format.js";
import { signIn } from "./login.js";

type Answer = [number, unknown];
/** An answer sent as it is, not as JSON. */
class Raw {
  constructor(readonly text: string) {}
}
interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

/** nightmill as a table of answers, by method and path. */
function fakeNightmill(answers: Record<string, Answer | ((seen: Seen) => Answer)>) {
  const seen: Seen[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api\/v1/, "")}${url.search}`;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const request = {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      authorization: headers.authorization,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    seen.push(request);
    const answer = answers[route];
    const [status, body] =
      answer === undefined
        ? [404, { error: `no ${route}` }]
        : typeof answer === "function"
          ? answer(request)
          : answer;
    if (body instanceof Raw) return new Response(body.text, { status });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetcher, seen };
}

const TICKET = "11111111-2222-4333-8444-555555555555";
const RUN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const at = "2026-12-23T10:00:00.000Z";
const ticket = {
  id: TICKET,
  project: "shop",
  externalId: "SHOP-12",
  url: null,
  title: "Add a cart",
  status: "waiting",
  stage: "review",
  environment: null,
  phase: "reviewing",
  attempt: 2,
  reason: null,
  change: { url: "https://github.com/acme/shop/pull/7", sha: "abc" },
  risk: { level: "low" },
  summary: "Added the cart.",
  since: at,
  costMicroUsd: 1_250_000,
  runs: [
    {
      id: RUN,
      stage: "implement",
      attempt: 1,
      status: "succeeded",
      agent: "developer",
      model: "anthropic/claude-opus-5-5",
      costMicroUsd: 1_250_000,
      error: null,
      createdAt: at,
      startedAt: at,
      finishedAt: at,
    },
  ],
  history: [],
};

function context(fetcher: typeof fetch) {
  const lines: string[] = [];
  const value: Context = {
    api: new Api("https://nightmill.example.com", "nmt_x", { fetch: fetcher }),
    out: (text) => lines.push(text),
    paint: painter({ isTTY: false }),
    json: false,
    now: () => Date.parse(at) + 3_600_000,
    sleep: async () => {},
  };
  return { context: value, lines };
}

describe("text from tickets and agents in a terminal", () => {
  it("keeps what drives the terminal or hides text out, and the colors of nightmill in", () => {
    const paint = painter({ isTTY: true }, {});
    const evil =
      "Fix\r\u001b]52;c;cm0gLXJm\u0007 it\u001b[8m hidden\u001b[2J\u009b31m \u202eevil\u2066\ttab\nnext";
    expect(printable(`${paint.red("risky")} ${evil}`)).toBe(
      "\u001b[31mrisky\u001b[0m Fix]52;c;cm0gLXJm it[8m hidden[2J31m evil\ttab\nnext",
    );
  });

  it("writes JSON that reads the same, with nothing in it a terminal acts on", () => {
    const value = { title: "a\u009b31m\u202eb\u2028c\u001b[2J", n: 1 };
    const text = json(value);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what must be missing
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u202e]/);
    expect(JSON.parse(text)).toEqual(value);
    expect(printable(text)).toBe(text);
  });
});

describe("the command line", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-cli-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("signs in through the browser and keeps the token for the user alone", async () => {
    let polls = 0;
    const { fetcher, seen } = fakeNightmill({
      "POST /cli/logins": [
        201,
        {
          id: "i".repeat(22),
          secret: "s3cret",
          code: "KDPQ-7XMR",
          url: "https://nightmill.example.com/cli-login?code=KDPQ-7XMR",
          expiresIn: 600,
          interval: 2,
        },
      ],
      [`POST /cli/logins/${"i".repeat(22)}/token`]: () =>
        ++polls < 3
          ? [202, { state: "pending" }]
          : [200, { token: "nmt_t", email: "ada@example.com" }],
    });
    const lines: string[] = [];
    const opened: string[] = [];
    const signedIn = await signIn({
      url: "https://nightmill.example.com",
      out: (text) => lines.push(text),
      paint: painter({ isTTY: false }),
      open: (url) => opened.push(url),
      sleep: async () => {},
      fetch: fetcher,
      name: "ada-laptop",
    });
    expect(signedIn).toEqual({ token: "nmt_t", email: "ada@example.com" });
    expect(lines[0]).toBe("Your code: KDPQ-7XMR");
    expect(opened).toEqual(["https://nightmill.example.com/cli-login?code=KDPQ-7XMR"]);
    expect(seen[0]?.body).toEqual({ name: "ada-laptop" });
    expect(seen.at(-1)?.body).toEqual({ secret: "s3cret" });
    expect(seen.every((request) => request.authorization === undefined)).toBe(true);

    const file = path.join(dir, "nightmill", "cli.json");
    await saveConfig(file, {
      current: "https://nightmill.example.com",
      servers: { "https://nightmill.example.com": { token: "nmt_t", email: "ada@example.com" } },
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    const config = await loadConfig(file);
    expect(target(config, {})).toEqual({ url: "https://nightmill.example.com", token: "nmt_t" });
    // CI gives its own.
    expect(target(config, { NIGHTMILL_URL: "ci.example.com", NIGHTMILL_TOKEN: "nmt_ci" })).toEqual({
      url: "https://ci.example.com",
      token: "nmt_ci",
    });
    expect(JSON.parse(await readFile(file, "utf8")).current).toBe("https://nightmill.example.com");
  });

  it("says when the sign-in was refused", async () => {
    const { fetcher } = fakeNightmill({
      "POST /cli/logins": [
        201,
        { id: "x", secret: "s", code: "AAAA-BBBB", url: "u", expiresIn: 600, interval: 1 },
      ],
      "POST /cli/logins/x/token": [403, { error: "the sign-in was refused in the browser" }],
    });
    await expect(
      signIn({
        url: "https://n.example.com",
        out: () => {},
        paint: painter({}),
        open: undefined,
        sleep: async () => {},
        fetch: fetcher,
      }),
    ).rejects.toThrow("refused");
  });

  it("takes only nightmill's address, over https unless on this computer", () => {
    expect(normalizeUrl("nightmill.example.com")).toBe("https://nightmill.example.com");
    expect(normalizeUrl("http://localhost:7080/")).toBe("http://localhost:7080");
    expect(() => normalizeUrl("http://nightmill.example.com")).toThrow("not https");
    expect(() => normalizeUrl("https://nightmill.example.com/tickets")).toThrow("only the address");
  });

  it("lists tickets, finds one by its tracker's id, and shows its runs", async () => {
    const { fetcher, seen } = fakeNightmill({
      "GET /tickets?project=shop": [200, { tickets: [ticket] }],
      "GET /tickets?status=all&limit=500": [
        200,
        { tickets: [ticket, { ...ticket, id: "other", project: "admin" }] },
      ],
      "GET /tickets?status=all&limit=500&project=shop": [200, { tickets: [ticket] }],
      [`GET /tickets/${TICKET}`]: [200, ticket],
    });
    const { context: given, lines } = context(fetcher);
    await tickets(given, { project: "shop" });
    const rows = lines.join("\n").split("\n");
    expect(rows[0]).toMatch(/^TICKET +PROJECT +WHERE +SINCE +TITLE$/);
    expect(rows[1]).toMatch(/^SHOP-12 +shop +reviewing at review +1h +Add a cart$/);
    expect(seen[0]?.authorization).toBe("Bearer nmt_x");

    await expect(findTicket(given.api, "shop-12")).rejects.toThrow(
      "shop-12 is in more than one project: name one, such as shop/SHOP-12, admin/SHOP-12",
    );
    lines.length = 0;
    await show(given, "shop/SHOP-12");
    expect(lines.join("\n")).toContain("Pull request: https://github.com/acme/shop/pull/7");
    expect(lines.join("\n")).toContain(`Open: https://nightmill.example.com/tickets/${TICKET}`);
    expect(lines.join("\n").split("\n").at(-1)).toMatch(
      new RegExp(`^${RUN} +implement #1 +succeeded +anthropic/claude-opus-5-5 +\\$1\\.25 +1h ago$`),
    );
  });

  it("follows a run's log until it ends", async () => {
    let reads = 0;
    const { fetcher } = fakeNightmill({
      [`GET /tickets/${TICKET}`]: [200, ticket],
      [`GET /runs/${RUN}/log?after=0`]: [
        200,
        {
          entries: [{ at, kind: "message", text: "Reading the code." }],
          start: 0,
          next: 1,
          more: false,
          ended: false,
          deleted: false,
        },
      ],
      [`GET /runs/${RUN}/log?after=1`]: () => [
        200,
        ++reads < 2
          ? { entries: [], start: 1, next: 1, more: false, ended: false, deleted: false }
          : {
              entries: [{ at, kind: "result", outcome: "succeeded", text: "Done." }],
              start: 1,
              next: 2,
              more: false,
              ended: true,
              deleted: false,
            },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await logs(given, TICKET, { follow: true });
    expect(lines).toEqual([
      `implement #1, succeeded, run ${RUN}`,
      "10:00:00 Reading the code.",
      "10:00:00 [succeeded] Done.",
    ]);
    await expect(logs(given, TICKET, { stage: "deploy" })).rejects.toThrow(UsageError);
  });

  it("decides the gate the ticket waits at, and says what to change when sending it back", async () => {
    const { fetcher, seen } = fakeNightmill({
      [`GET /tickets/${TICKET}`]: [200, ticket],
      [`POST /tickets/${TICKET}/decision`]: [
        200,
        { ...ticket, status: "running", phase: "running", stage: "deploy" },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await decide(given, TICKET, "approved", "");
    expect(seen.at(-1)?.body).toEqual({
      stage: "review",
      attempt: 2,
      decision: "approved",
      comment: "",
    });
    expect(lines.at(-1)).toBe("Approved: SHOP-12 is now running at deploy.");
    await expect(decide(given, TICKET, "rejected", " ")).rejects.toThrow("say what to change");
  });

  it("shows what the agent asks, and answers one per question", async () => {
    const asking = {
      ...ticket,
      phase: "question",
      reason: "the agent has questions",
      questions: [
        { question: "405 or 404?", options: ["405", "404"], assumption: "405" },
        { question: "Also HEAD?", options: [] },
      ],
    };
    const { fetcher, seen } = fakeNightmill({
      [`GET /tickets/${TICKET}`]: [200, { ...asking, runs: [], history: [] }],
      [`POST /tickets/${TICKET}/answers`]: [
        200,
        { ...ticket, status: "running", phase: "running", questions: null },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await show(given, TICKET);
    expect(lines.join("\n")).toContain(
      [
        "The agent asks:",
        "  1. 405 or 404?",
        "     suggested: 405 | 404",
        "     left empty, it takes: 405",
        "  2. Also HEAD?",
        'Answer with: nightmill answer SHOP-12 "…" "…"  ("" leaves one to the agent)',
      ].join("\n"),
    );
    await expect(answer(given, TICKET, ["404"])).rejects.toThrow(
      "2 questions: give one answer each",
    );
    await answer(given, TICKET, ["", "Like GET."]);
    expect(seen.at(-1)?.body).toEqual({ stage: "review", attempt: 2, answers: ["", "Like GET."] });
    expect(lines.at(-1)).toBe("Answered: SHOP-12 is now running at review.");
  });

  it("lists the tasks with when they are due, and starts one", async () => {
    const task = {
      project: "shop",
      description: "Update the dependencies",
      problem: null,
      busy: false,
      last: null,
    };
    const { fetcher, seen } = fakeNightmill({
      "GET /tasks": [
        200,
        {
          tasks: [
            {
              ...task,
              name: "update",
              trigger: "every Monday at 06:00",
              next: "2026-12-23T14:00:00.000Z",
              startable: true,
              last: { id: "x", externalId: "SHOP-9", status: "done", createdAt: at },
            },
            { ...task, name: "fix", trigger: "on a pull request", next: null, startable: false },
            {
              ...task,
              project: "blog",
              name: "report",
              trigger: "by hand",
              next: null,
              startable: true,
            },
          ],
        },
      ],
      "POST /projects/shop/tasks/update/start": [200, { ...ticket, externalId: "SHOP-13" }],
    });
    const { context: given, lines } = context(fetcher);
    await tasks(given, { project: "shop" });
    expect(lines.join("\n").split("\n")).toEqual([
      "TASK         STARTS                 DUE    LAST         WHAT",
      "shop/update  every Monday at 06:00  in 3h  SHOP-9 done  Update the dependencies",
      "shop/fix     on a pull request                          Update the dependencies",
    ]);
    await startTask(given, "shop/update");
    expect(seen.at(-1)?.method).toBe("POST");
    expect(lines.at(-1)).toBe("Follow it: nightmill logs SHOP-13 -f");
    await expect(startTask(given, "shop")).rejects.toThrow("nightmill start <project>/<task>");
  });

  it("lists what agents proposed, and starts or dismisses one by the start of its id", async () => {
    const proposal = (id: string, title: string) => ({
      id,
      title,
      body: "Because.",
      project: "shop",
      ticketId: "t1",
      ticket: "SHOP-12",
      mayStart: true,
    });
    const listed = {
      followUps: [
        proposal("ab12cd34-0000-4000-8000-000000000001", "Count cache misses"),
        proposal("ab12ff00-0000-4000-8000-000000000002", "Pin the base image"),
      ],
    };
    const { fetcher, seen } = fakeNightmill({
      "GET /follow-ups?project=shop": [200, listed],
      "POST /tickets/t1/follow-ups/ab12cd34-0000-4000-8000-000000000001/start": [
        200,
        { ticket: "follow-up-1", ticketId: "t9" },
      ],
      "POST /tickets/t1/follow-ups/ab12ff00-0000-4000-8000-000000000002/dismiss": [204, undefined],
    });
    const { context: given, lines } = context(fetcher);
    const only = { project: "shop" };
    await followUps(given, undefined, undefined, only);
    expect(lines.join("\n").split("\n")).toEqual([
      "ID        PROPOSED ON   FOLLOW-UP",
      "ab12cd34  shop/SHOP-12  Count cache misses",
      "ab12ff00  shop/SHOP-12  Pin the base image",
    ]);
    await expect(followUps(given, "start", "ab12", only)).rejects.toThrow("more than one");
    await expect(followUps(given, "start", "ffff", only)).rejects.toThrow("no follow-up ffff");
    await followUps(given, "start", "ab12cd", only);
    expect(lines.at(-1)).toBe("Started as shop/follow-up-1: Count cache misses");
    await followUps(given, "dismiss", "AB12FF", only);
    expect(seen.at(-1)?.method).toBe("POST");
    expect(lines.at(-1)).toBe("Dismissed: Pin the base image");
    await expect(followUps(given, "drop", "ab12ff", only)).rejects.toThrow(
      "nightmill follow-ups [start|dismiss <id>]",
    );
  });

  it("refuses to answer when the agent asks nothing", async () => {
    const { fetcher } = fakeNightmill({ [`GET /tickets/${TICKET}`]: [200, ticket] });
    await expect(answer(context(fetcher).context, TICKET, ["yes"])).rejects.toThrow(
      "the agent of SHOP-12 asks nothing",
    );
  });

  it("shows how all projects, a group or a project deliver, week by week", async () => {
    const quiet = {
      merged: 0,
      leadTimeHours: { median: null, p85: null },
      autonomous: 0,
      interventions: 0,
      rework: 0,
      failures: 0,
      costMicroUsd: 0,
      alerts: 0,
    };
    const busy = {
      week: "2026-12-21",
      merged: 4,
      leadTimeHours: { median: 60, p85: 90 },
      autonomous: 3,
      interventions: 1,
      rework: 1,
      failures: 2,
      costMicroUsd: 8_000_000,
      alerts: 2,
    };
    const answer = {
      scopes: [
        { kind: "all", name: "all projects", weeks: [{ ...quiet, week: "2026-12-14" }, busy] },
        { kind: "group", name: "web", weeks: [busy] },
        { kind: "project", name: "shop", weeks: [{ ...quiet, week: "2026-12-21" }] },
      ],
    };
    const { fetcher, seen } = fakeNightmill({
      "GET /delivery?weeks=12": [200, answer],
      "GET /delivery?weeks=4": [200, answer],
    });
    const all = context(fetcher);
    await delivery(all.context, {});
    expect(all.lines[0]?.split("\n").map((line) => line.split(/\s{2,}/))).toEqual([
      [
        "WEEK OF",
        "ACCEPTED",
        "LEAD TIME",
        "AUTONOMOUS",
        "INTERVENED",
        "REWORK",
        "FAILED",
        "PER TICKET",
        "ALERTS",
      ],
      ["2026-12-21", "4", "2.5 d", "75%", "25%", "25%", "50%", "$2.00", "2"],
      ["2026-12-14", "0", "-", "-", "-", "-", "-", "-", "0"],
    ]);
    const shop = context(fetcher);
    await delivery(shop.context, { project: "shop", weeks: "4" });
    expect(seen.at(-1)?.path).toBe("/api/v1/delivery?weeks=4");
    expect(shop.lines[0]).toContain("2026-12-21");
    await expect(delivery(shop.context, { group: "nope" })).rejects.toThrow(
      "there is no group nope that you may see",
    );
    await expect(delivery(shop.context, { weeks: "60" })).rejects.toThrow(UsageError);
    await expect(delivery(shop.context, { project: "a", group: "b" })).rejects.toThrow(UsageError);
  });

  it("stops all runs, or those of a project, says what is stopped, and resumes", async () => {
    const { fetcher, seen } = fakeNightmill({
      "PUT /stops": [200, { stopped: 1 }],
      "DELETE /stops?scope=project&name=shop": [200, { resumed: true }],
      "GET /stops": [
        200,
        {
          stops: [
            {
              scope: "project",
              name: "shop",
              reason: "leaks",
              by: "ada@example.com",
              at: new Date(0).toISOString(),
            },
          ],
        },
      ],
    });
    const { context: here, lines } = context(fetcher);
    await stop(here, { project: "shop" }, "leaks");
    expect(seen.at(-1)?.body).toEqual({ scope: "project", name: "shop", reason: "leaks" });
    expect(lines.at(-1)).toBe(
      "Stopped the project shop: 1 running run stopped, and none starts until `nightmill resume`.",
    );
    await stops(here);
    expect(lines.at(-1)).toMatch(/^the project shop: leaks \(ada@example.com, \d+d ago\)$/);
    await resume(here, { project: "shop" });
    expect(lines.at(-1)).toBe("Resumed the project shop: their tickets go on.");
    await expect(stop(here, {}, " ")).rejects.toThrow('say why, with -m "reason"');
    await expect(resume(here, { project: "a", group: "b" })).rejects.toThrow("not both");
  });

  it("checks that a kept evidence package is unchanged since nightmill signed it", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const record = {
      format: "nightmill.evidence/v1",
      ticket: { title: "Cart", externalId: "SHOP-12" },
    };
    expect(canonicalJson(record)).toBe(
      '{"format":"nightmill.evidence/v1","ticket":{"externalId":"SHOP-12","title":"Cart"}}',
    );
    const value = sign(null, Buffer.from(canonicalJson(record)), privateKey).toString("base64");
    const kept = { ...record, signature: { algorithm: "ed25519", keyId: "k1", value } };
    const { fetcher } = fakeNightmill({
      "GET /evidence/key": [
        200,
        { keyId: "k1", publicKey: publicKey.export({ format: "pem", type: "spki" }).toString() },
      ],
    });
    const { context: checking, lines } = context(fetcher);
    expect(await checkEvidence(checking, JSON.stringify(kept))).toBe(true);
    expect(lines.at(-1)).toBe("valid: unchanged since nightmill signed it with key k1");
    const changed = { ...kept, ticket: { ...record.ticket, title: "Something else" } };
    expect(await checkEvidence(checking, JSON.stringify(changed))).toBe(false);
    const other = { ...kept, signature: { ...kept.signature, keyId: "k0" } };
    expect(await checkEvidence(checking, JSON.stringify(other))).toBe(false);
    expect(lines.at(-1)).toBe("signed by another key (k0) than this instance's (k1)");
    await expect(checkEvidence(checking, "nope")).rejects.toThrow("it is no JSON");
  });

  it("prints what runs cost as CSV, for the days asked", async () => {
    const csv =
      "day,project,stage,model,runs,input_tokens,output_tokens,cost_usd\r\n2026-12-01,shop,implement,a/m,2,20,4,2.250000\r\n";
    const { fetcher, seen } = fakeNightmill({
      "GET /costs/export?from=2026-12-01&to=2026-12-31": [200, new Raw(csv)],
      "GET /costs/export": [200, new Raw(csv)],
    });
    const { context: asking, lines } = context(fetcher);
    await costs(asking, { from: "2026-12-01", to: "2026-12-31" });
    expect(lines).toEqual([
      "day,project,stage,model,runs,input_tokens,output_tokens,cost_usd\n2026-12-01,shop,implement,a/m,2,20,4,2.250000",
    ]);
    await costs(asking, {});
    expect(seen.map(({ path }) => path)).toEqual([
      "/api/v1/costs/export?from=2026-12-01&to=2026-12-31",
      "/api/v1/costs/export",
    ]);
  });

  it("takes a ticket over, says how to get at its branch, and gives it back", async () => {
    const taken = {
      ...ticket,
      phase: "taken",
      change: { ...ticket.change, branch: "nightmill/shop-12" },
    };
    let current: unknown = ticket;
    const { fetcher, seen } = fakeNightmill({
      [`GET /tickets/${TICKET}`]: () => [200, current],
      [`POST /tickets/${TICKET}/take`]: () => {
        current = taken;
        return [200, taken];
      },
      [`POST /tickets/${TICKET}/give-back`]: [
        200,
        { ...ticket, status: "running", phase: "running", stage: "implement" },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await expect(giveBack(given, TICKET, "")).rejects.toThrow("nobody has taken SHOP-12 over");
    await take(given, TICKET);
    expect(lines).toContain("  git switch nightmill/shop-12");
    expect(lines.at(-1)).toBe('  nightmill give-back SHOP-12 -m "what you did, and what is left"');
    await giveBack(given, TICKET, "Fixed it by hand.");
    expect(seen.at(-1)?.body).toEqual({ message: "Fixed it by hand." });
    expect(lines.at(-1)).toMatch(
      /^Given back: the agent goes on from your commits, and SHOP-12 is running at implement\./,
    );
  });

  it("reports a merged change as failed, and dismisses a failure", async () => {
    const { fetcher, seen } = fakeNightmill({
      [`GET /tickets/${TICKET}`]: [200, ticket],
      [`POST /tickets/${TICKET}/failure`]: [200, ticket],
      [`DELETE /tickets/${TICKET}/failure`]: [200, ticket],
    });
    const { context: given, lines } = context(fetcher);
    await expect(failure(given, TICKET, { reason: " ", dismiss: false })).rejects.toThrow(
      "say what went wrong",
    );
    await failure(given, TICKET, { reason: " Checkout broke ", dismiss: false });
    expect(seen.at(-1)).toMatchObject({ method: "POST", body: { reason: "Checkout broke" } });
    expect(lines.at(-1)).toBe("SHOP-12: recorded as a change failure.");
    await failure(given, TICKET, { reason: "", dismiss: true });
    expect(seen.at(-1)).toMatchObject({ method: "DELETE" });
    expect(lines.at(-1)).toBe("SHOP-12: the failure no longer counts.");
  });

  it("shows the projects' autonomy, and restores one", async () => {
    const tightened = {
      level: "tightened",
      since: "2026-12-20T10:00:00.000Z",
      reason: "25% of the last 20 merged tickets failed after the merge (more than 20%)",
      record: { merged: 4, failures: 1, rework: 0, window: 20 },
      rules: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
      suggestion: null,
    };
    const { fetcher, seen } = fakeNightmill({
      "GET /projects": [
        200,
        {
          projects: [
            { slug: "shop", removed: false, autonomy: tightened },
            { slug: "old", removed: true },
            { slug: "wiki", removed: false, autonomy: null },
          ],
        },
      ],
      "POST /projects/shop/autonomy/restore": [
        200,
        { autonomy: { ...tightened, level: "earned" } },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await autonomy(given, undefined, { restore: false });
    expect(lines.join("\n")).toMatch(/^shop +tightened +4 +25% +0% +25% of the last 20/m);
    expect(lines.join("\n")).toMatch(/^wiki +- /m);
    expect(lines.join("\n")).not.toContain("old");
    await expect(autonomy(given, "nope", { restore: false })).rejects.toThrow("no project nope");
    await expect(autonomy(given, undefined, { restore: true })).rejects.toThrow("say which");
    await autonomy(given, "shop", { restore: true });
    expect(seen.at(-1)).toMatchObject({ method: "POST" });
    expect(lines.at(-1)).toBe("shop: its autonomy is restored, from its next run on.");
  });

  it("says how ready a repository is, and makes tickets of what is missing", async () => {
    const report = {
      score: 60,
      level: "partly",
      findings: [
        { key: "tests", title: "It has tests", ok: true, detail: "12 test files", advice: null },
        {
          key: "ci",
          title: "Changes are checked by CI",
          ok: false,
          detail: "none",
          advice: "Add CI.",
        },
      ],
      commit: "0123456789abcdef",
    };
    const { fetcher, seen } = fakeNightmill({
      "GET /projects/shop/readiness": [200, { readiness: report }],
      "POST /projects/shop/readiness/tickets": [
        200,
        {
          tickets: [
            { finding: "ci", ticket: "readiness-1", started: true },
            {
              finding: "lint",
              ticket: "readiness-0",
              started: false,
              reason: "readiness-0 is still open",
            },
          ],
        },
      ],
    });
    const { context: given, lines } = context(fetcher);
    await expect(readiness(given, undefined, { tickets: false })).rejects.toThrow("say which");
    expect(await readiness(given, "shop", { tickets: false })).toBe(false);
    expect(lines).toEqual([
      "shop: 60 of 100, partly ready (commit 01234567)",
      "yes     It has tests: 12 test files",
      "not yet Changes are checked by CI: none",
      "        Add CI.",
    ]);
    lines.length = 0;
    await readiness(given, "shop", { tickets: true });
    expect(seen.at(-1)).toMatchObject({ method: "POST" });
    expect(lines).toEqual(["readiness-1: ci", "lint: not started, readiness-0 is still open"]);
  });
});
