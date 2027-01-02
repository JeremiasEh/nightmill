import { newSealingKey, SealingKey } from "@nightmill/sdk/sealed";
import type {
  Changes,
  LogEntry,
  ModelView,
  ProjectView,
  RolesView,
  RunLogView,
  RunView,
  SessionView,
  TicketDetailView,
  TicketView,
} from "@nightmill/server/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, createAppState } from "./app.js";
import { laterOf } from "./components/needs-you.js";
import { away } from "./lib/away.js";
import { deviceLabel } from "./lib/push.js";

type Answer = (request: { url: URL; body: unknown }) => [status: number, body?: unknown];
/** What the server answers, by `METHOD path`. */
let answers: Record<string, Answer>;

const USER: SessionView = {
  user: { id: "u1", email: "jo@example.com", name: "Jo" },
  role: "admin",
  roles: ["admin"],
  gates: ["requirements", "architecture", "code", "verification", "deploy"],
  answers: true,
  projectRoles: {},
  hasPassword: true,
  version: "dev",
};
const AT = "2026-01-02T12:00:00.000Z";

const project = (fields: Partial<ProjectView> = {}): ProjectView => ({
  slug: "shop",
  name: "Shop",
  repositoryUrl: null,
  tickets: {},
  costMicroUsd: 2_000_000,
  budgets: [],
  removed: false,
  ...fields,
});
const ticket = (fields: Partial<TicketView> = {}): TicketView => ({
  id: "t1",
  project: "shop",
  externalId: "0001-cart",
  url: null,
  title: "Add a cart",
  environment: null,
  status: "running",
  stage: "implementation",
  phase: "running",
  attempt: 1,
  reason: null,
  change: null,
  summary: null,
  questions: null,
  risk: null,
  replay: null,
  since: AT,
  costMicroUsd: 500_000,
  createdAt: AT,
  updatedAt: AT,
  // The server says it for waiting tickets: here, whoever looks may.
  ...(fields.status === "waiting" ? { may: { decide: true, answer: true } } : {}),
  ...fields,
});
const companyRole = (
  name: string,
  title: string,
  access: "viewer" | "reviewer" | "admin",
  gates: RolesView["roles"][number]["gates"],
  people = 0,
) => ({
  name,
  title,
  description: null,
  access,
  gates,
  answers: access !== "viewer",
  builtIn: false,
  people,
});
const ROLES_VIEW: RolesView = {
  roles: [
    companyRole("stakeholder", "Stakeholder", "viewer", []),
    companyRole("product-owner", "Product owner", "reviewer", ["requirements", "verification"], 1),
    companyRole("developer", "Developer", "reviewer", ["code"]),
    companyRole("operations", "Operations", "reviewer", ["deploy"], 1),
    { ...companyRole("viewer", "Viewer", "viewer", []), builtIn: true },
    {
      ...companyRole("reviewer", "Reviewer", "reviewer", [
        "requirements",
        "architecture",
        "code",
        "verification",
        "deploy",
      ]),
      builtIn: true,
    },
    {
      ...companyRole(
        "admin",
        "Administrator",
        "admin",
        ["requirements", "architecture", "code", "verification", "deploy"],
        1,
      ),
      builtIn: true,
    },
  ],
  changeable: true,
};
const run = (fields: Partial<RunView> = {}): RunView => ({
  id: "r1",
  stage: "implementation",
  attempt: 1,
  status: "succeeded",
  agent: "developer",
  model: "claude-opus-5-5",
  failoverFrom: null,
  pipelineUrl: null,
  inputTokens: 1200,
  outputTokens: 300,
  costMicroUsd: 500_000,
  repeatable: true,
  error: null,
  createdAt: AT,
  startedAt: AT,
  finishedAt: "2026-01-02T12:07:05.000Z",
  ...fields,
});
const detail = (fields: Partial<TicketDetailView> = {}): TicketDetailView => ({
  ...ticket(),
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
  // What pictures of flows need, which jsdom does not have.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  answers = {
    "GET /session": () => [200, USER],
    "GET /setup/model": () => [
      200,
      { credentials: { anthropic: { name: "anthropic_api_key", source: "file" } } },
    ],
    "GET /projects": () => [
      200,
      {
        projects: [
          project({ budgets: [{ period: "month", limitMicroUsd: 5e6, spentMicroUsd: 6e6 }] }),
          project({ slug: "blog", name: "Blog", costMicroUsd: 1_000_000 }),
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
  vi.restoreAllMocks();
});

describe("login", () => {
  it("asks for a login, explains a failure, and then shows the page that was asked for", async () => {
    answers["GET /session"] = () => [401, { error: "sign in first" }];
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
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("wrong e-mail address or password");

    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "right{Enter}");
    await screen.findByRole("heading", { name: "Add a cart" });
    // Its record for audits, as a file.
    expect(screen.getByRole("link", { name: "Download the evidence" }).getAttribute("href")).toBe(
      "/api/v1/tickets/t1/evidence",
    );
  });

  it("offers the login of a provider, and says why it did not work", async () => {
    answers["GET /session"] = () => [401, { error: "sign in first" }];
    answers["GET /login"] = () => [200, { oidc: { name: "Keycloak" } }];
    window.history.replaceState(null, "", "/?login=role");
    open("/");
    const link = await screen.findByRole("link", { name: "Sign in with Keycloak" });
    expect(link.getAttribute("href")).toBe("/api/v1/login/oidc");
    expect(screen.getByRole("alert").textContent).toContain("You have no access");
    cleanup();
    window.history.replaceState(null, "", "/?login=toString");
    open("/");
    await screen.findByRole("link", { name: "Sign in with Keycloak" });
    expect(screen.queryByRole("alert")).toBeNull();
    window.history.replaceState(null, "", "/");
  });

  it("sets up the first administrator with the code from the link in the log", async () => {
    answers["GET /session"] = () => [401, { error: "sign in first" }];
    answers["GET /login"] = () => [200, { oidc: null, setup: true }];
    const sent: unknown[] = [];
    answers["POST /setup"] = ({ body }) => {
      sent.push(body);
      return sent.length === 1 ? [400, { error: "use at least 15 characters" }] : [200, USER];
    };
    window.history.replaceState(null, "", "/#setup=ABCD-EFGH");
    open("/");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Your name"), "Jo");
    expect(screen.queryByLabelText("Setup code")).toBeNull();
    await user.type(screen.getByLabelText("E-mail address"), "jo@example.com");
    await user.type(screen.getByLabelText("Password"), "a long password here");
    await user.type(screen.getByLabelText("Password again"), "another one");
    await user.click(screen.getByRole("button", { name: "Create administrator" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The passwords are not the same.");
    expect(sent).toEqual([]);

    await user.clear(screen.getByLabelText("Password again"));
    await user.type(screen.getByLabelText("Password again"), "a long password here");
    await user.click(screen.getByRole("button", { name: "Create administrator" }));
    expect((await screen.findByRole("alert")).textContent).toBe("use at least 15 characters");
    await user.click(screen.getByRole("button", { name: "Create administrator" }));
    await screen.findByRole("link", { name: "Tickets" });
    expect(sent[1]).toEqual({
      code: "ABCD-EFGH",
      name: "Jo",
      email: "jo@example.com",
      password: "a long password here",
    });
    expect(window.location.hash).toBe("");
  });

  it("asks for the setup code if the address does not have it", async () => {
    answers["GET /session"] = () => [401, { error: "sign in first" }];
    answers["GET /login"] = () => [200, { oidc: null, setup: true }];
    open("/");
    expect(await screen.findByLabelText("Setup code")).toBeTruthy();
    expect(screen.getByText(/docker compose logs server/)).toBeTruthy();
  });

  it("says before the form where nightmill.yaml lists the projects, and how to move them", async () => {
    sessionStorage.clear();
    answers["GET /session"] = () => [200, { ...USER, role: "admin" }];
    answers["GET /projects"] = () => [200, { projects: [] }];
    answers["GET /settings"] = () => [
      200,
      {
        version: 1,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: { scm: "store", projects: "file" },
        settings: { scm: { github: { appId: "42" } }, projects: [] },
        stored: {},
      },
    ];
    answers["GET /onboarding"] = () => [
      200,
      { answers: { skipped: [], step: "project" }, finishedAt: null },
    ];
    open("/welcome");
    expect(
      await screen.findByText("docker compose exec server nightmill config move projects"),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Repository")).toBeNull();
  });

  it("starts the guide with the plan from nightmill's website", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "admin" }];
    answers["GET /projects"] = () => [200, { projects: [] }];
    answers["GET /onboarding"] = () => [200, { answers: { skipped: [] }, finishedAt: null }];
    const puts: { answers: Record<string, unknown> }[] = [];
    answers["PUT /onboarding"] = ({ body }) => {
      puts.push(body as (typeof puts)[number]);
      return [200, body as object];
    };
    localStorage.setItem(
      "nightmill.plan",
      JSON.stringify({ scale: "team", models: "claude", signIn: "sso", tickets: "git" }),
    );
    open("/welcome");
    expect((await screen.findByRole("status")).textContent).toContain(
      "plan from nightmill's website",
    );
    expect((screen.getByRole("radio", { name: /A team/ }) as HTMLInputElement).checked).toBe(true);
    // A team that planned its company's sign-in gets that step too.
    const steps = within(screen.getByRole("navigation", { name: "Steps of the guided setup" }));
    expect(steps.getByRole("button", { name: /Sign-in with your company/ })).toBeTruthy();
    await waitFor(() =>
      expect(puts[0]?.answers).toMatchObject({
        scale: "team",
        models: "claude",
        signIn: "sso",
        tickets: "git",
        planned: true,
      }),
    );
    await waitFor(() => expect(localStorage.getItem("nightmill.plan")).toBeNull());
  });

  it("guides a new administrator step by step, with only the steps their answers need", async () => {
    sessionStorage.clear();
    answers["GET /session"] = () => [200, { ...USER, role: "admin" }];
    answers["GET /projects"] = () => [200, { projects: [] }];
    answers["GET /settings"] = () => [
      200,
      {
        version: 1,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: { scm: "store" },
        settings: { scm: { github: { appId: "42" } } },
        stored: {},
      },
    ];
    answers["GET /setup/repositories"] = () => [
      200,
      {
        repositories: [
          { scm: "github", repository: "github.com/acme/shop", private: true, project: null },
        ],
      },
    ];
    let saved = { answers: { skipped: [] }, finishedAt: null as string | null };
    const puts: { answers: Record<string, unknown>; finished?: boolean }[] = [];
    answers["GET /onboarding"] = () => [200, saved];
    answers["PUT /onboarding"] = ({ body }) => {
      const update = body as (typeof puts)[number];
      puts.push(update);
      saved = {
        answers: update.answers as typeof saved.answers,
        finishedAt: update.finished ? "2026-12-20T10:00:00.000Z" : saved.finishedAt,
      };
      return [200, saved];
    };
    const { router } = open("/");
    await waitFor(() => expect(router.state.location.pathname).toBe("/welcome"));
    const user = userEvent.setup();
    const steps = () =>
      within(screen.getByRole("navigation", { name: "Steps of the guided setup" }))
        .getAllByRole("button")
        .map((each) => each.textContent);

    await user.click(await screen.findByRole("radio", { name: /Just me/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(steps().some((text) => text?.includes("Your team"))).toBe(false);
    await user.click(screen.getByRole("button", { name: /Welcome/ }));
    await user.click(screen.getByRole("radio", { name: /A company/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(steps().filter((text) => /team|Sign-in/.test(text ?? "")).length).toBe(2);
    expect(puts.at(-1)?.answers).toMatchObject({ scale: "company", step: "code" });

    // Connected already: the step says so, and can be left.
    expect((await screen.findByRole("button", { name: /GitHub/ })).textContent).toContain("set up");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Continue" })); // models: a file has the key
    await user.click(screen.getByRole("radio", { name: /Merge small, safe changes/ }));
    await user.type(screen.getByLabelText(/Most the models may cost/), "300");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(puts.at(-1)?.answers).toMatchObject({ autonomy: "low", preset: "story", monthUsd: 300 });

    // The first project starts with those answers.
    await user.click(screen.getByRole("button", { name: /Your first project/ }));
    expect(await screen.findByRole("option", { name: "acme/shop (private)" })).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Repository"), "github.com/acme/shop");
    expect(
      (screen.getByRole("radio", { name: /Small changes merge by themselves/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect((screen.getByLabelText(/Budget per month/) as HTMLInputElement).value).toBe("300");

    await user.click(screen.getByRole("button", { name: /Ready/ }));
    expect(screen.getByText(/These steps are still open/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Go to the board" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(puts.at(-1)?.finished).toBe(true);
  });

  it("lets an administrator create the GitHub App, and shows what is done", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "admin" }];
    const settings = {
      version: 0,
      locked: false,
      fromFile: false,
      ignored: [],
      sources: { scm: "default" },
      settings: { scm: {} },
      stored: {},
    };
    answers["GET /settings"] = () => [200, settings];
    const sent: unknown[] = [];
    answers["POST /setup/github"] = ({ body }) => {
      sent.push(body);
      return [200, { action: "https://github.com/settings/apps/new?state=s", manifest: "{}" }];
    };
    const submitted: string[] = [];
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
      this: HTMLFormElement,
    ) {
      submitted.push(`${this.method} ${this.action} ${new FormData(this).get("manifest")}`);
    });
    open("/setup");
    const user = userEvent.setup();
    // First where the code lives, then its form.
    const field = { selector: "input" };
    expect(screen.queryByLabelText(/Organization/, field)).toBeNull();
    await user.click(await screen.findByRole("button", { name: /GitHub/ }));
    await user.type(await screen.findByLabelText(/Organization/, field), "acme");
    await user.click(screen.getByRole("button", { name: "Create GitHub App" }));
    await vi.waitFor(() =>
      expect(submitted).toEqual(["post https://github.com/settings/apps/new?state=s {}"]),
    );
    expect(sent).toEqual([{ organization: "acme", host: "github.com", returnTo: "/setup" }]);
    cleanup();

    answers["GET /settings"] = () => [
      200,
      { ...settings, sources: { scm: "store" }, settings: { scm: { github: { appId: "42" } } } },
    ];
    open("/setup");
    const connected = await screen.findByRole("button", { name: /GitHub/ });
    expect(connected.textContent).toContain("set up");
    await userEvent.setup().click(connected);
    expect(await screen.findByText(/through the GitHub App 42/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create GitHub App" })).toBeNull();
  });

  it("connects GitLab with an access token, stored before the settings", async () => {
    const stored = { login: { sessionHours: 8 } };
    answers["GET /settings"] = () => [
      200,
      {
        version: 3,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored,
      },
    ];
    const sent: string[] = [];
    answers["PUT /secrets/gitlab_token"] = ({ body }) => {
      sent.push(`secret ${JSON.stringify(body)}`);
      return [204, undefined];
    };
    answers["PUT /settings"] = ({ body }) => {
      sent.push(`settings ${JSON.stringify(body)}`);
      return [200, { version: 4 }];
    };
    open("/setup");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /GitLab/ }));
    await user.clear(screen.getByLabelText("Address"));
    await user.type(screen.getByLabelText("Address"), "https://git.example.com/");
    await user.type(screen.getByLabelText("Access token"), "short");
    await user.click(screen.getByRole("button", { name: "Connect GitLab" }));
    expect((await screen.findByRole("alert")).textContent).toContain("whole access token");
    await user.clear(screen.getByLabelText("Access token"));
    await user.type(screen.getByLabelText("Access token"), "glpat-0123456789abcdefghij");
    await user.click(screen.getByRole("button", { name: "Connect GitLab" }));
    await screen.findByText(/nightmill restarts to connect/);
    expect(sent).toEqual([
      'secret {"value":"glpat-0123456789abcdefghij"}',
      `settings ${JSON.stringify({
        base: 3,
        settings: { ...stored, scm: { gitlab: { url: "https://git.example.com" } } },
        comment: "scm: GitLab at https://git.example.com",
      })}`,
    ]);
  });

  it("connects Bitbucket with an access token, stored before the settings", async () => {
    const stored = { scm: { gitlab: { url: "https://gitlab.com" } } };
    answers["GET /settings"] = () => [
      200,
      {
        version: 5,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: stored,
        stored,
      },
    ];
    const sent: string[] = [];
    answers["PUT /secrets/bitbucket_token"] = ({ body }) => {
      sent.push(`secret ${JSON.stringify(body)}`);
      return [204, undefined];
    };
    answers["PUT /settings"] = ({ body }) => {
      sent.push(`settings ${JSON.stringify(body)}`);
      return [200, { version: 6 }];
    };
    open("/setup");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Bitbucket/ }));
    await user.type(screen.getByLabelText("Access token"), "ATCTT3xFfGN0-0123456789");
    await user.click(screen.getByRole("button", { name: "Connect Bitbucket" }));
    await screen.findByText(/nightmill restarts to connect/);
    expect(sent).toEqual([
      'secret {"value":"ATCTT3xFfGN0-0123456789"}',
      `settings ${JSON.stringify({
        base: 5,
        settings: { scm: { gitlab: { url: "https://gitlab.com" }, bitbucket: {} } },
        comment: "scm: Bitbucket",
      })}`,
    ]);
  });

  it("tells of a new release on Setup and at the Admin link, with the command to update", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored: {},
      },
    ];
    const latest = {
      version: "0.4.0",
      url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.4.0",
      publishedAt: null,
    };
    const updates = {
      enabled: true,
      current: "0.3.0",
      latest,
      available: true,
      checkedAt: null,
      error: null,
      kubernetes: false,
    };
    answers["GET /setup/updates"] = () => [200, updates];
    open("/setup");
    const notice = await screen.findByText("nightmill 0.4.0 is out; this is 0.3.0.");
    const card = notice.closest('[role="status"]') as HTMLElement;
    expect(
      within(card)
        .getByRole("link", { name: /What is new/ })
        .getAttribute("href"),
    ).toBe(latest.url);
    expect(card.textContent).toContain("releases/latest/download/install.sh | sh");
    // The sidebar says so too, at Settings.
    expect(screen.getByRole("link", { name: /^Settings ?\(update available\)$/ })).toBeTruthy();
    cleanup();

    answers["GET /setup/updates"] = () => [200, { ...updates, current: "0.4.0", available: false }];
    open("/setup");
    expect(
      await screen.findByText(/Version 0\.4\.0\. The latest release is 0\.4\.0\./),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
  });

  it("downloads the secrets only with the password again and a long passphrase", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored: {},
      },
    ];
    answers["GET /setup/backups"] = () => [
      200,
      { tracked: true, backups: [], copiesChangeable: false },
    ];
    const sent: unknown[] = [];
    answers["POST /setup/backups/secrets"] = ({ body }) => {
      sent.push(body);
      return (body as { password: string }).password === "right"
        ? [200, { format: "nightmill-secrets" }]
        : [403, { error: "the password is wrong" }];
    };
    const saved: string[] = [];
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL() {} }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    open("/setup");
    const user = userEvent.setup();
    await user.click(await screen.findByText("Download the secrets"));
    const fill = async (password: string, passphrase: string, again = passphrase) => {
      for (const [label, value] of [
        ["Your password, again", password],
        ["A passphrase for the file", passphrase],
        ["The passphrase again", again],
      ] as const) {
        await user.clear(screen.getByLabelText(label));
        await user.type(screen.getByLabelText(label), value);
      }
      await user.click(screen.getByRole("button", { name: "Download" }));
    };
    await fill("right", "too short");
    expect(screen.getByRole("alert").textContent).toBe(
      "Use a passphrase of at least 16 characters.",
    );
    await fill("right", "a long passphrase here", "a long passphrase her");
    expect(screen.getByRole("alert").textContent).toBe("The passphrases are not the same.");
    expect(sent).toEqual([]);
    await fill("wrong", "a long passphrase here");
    expect((await screen.findByRole("alert")).textContent).toBe("the password is wrong");
    await fill("right", "a long passphrase here");
    expect((await screen.findByText(/Downloaded/)).textContent).toMatch(/apart from the backups/);
    expect(sent.at(-1)).toEqual({ password: "right", passphrase: "a long passphrase here" });
    expect(saved).toEqual(["nightmill-secrets.json"]);
    // Nothing of it stays in the form.
    expect((screen.getByLabelText("A passphrase for the file") as HTMLInputElement).value).toBe("");
    click.mockRestore();
  });

  it("shows how the backups go, where nightmill makes them", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored: {},
      },
    ];
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
    const backup = (hours: number, kind = "backup", suffix = "") => ({
      name: `nightmill-${hours}.dump${suffix}`,
      kind,
      at: hoursAgo(hours),
      bytes: 70_000,
    });
    const step = async (backups: unknown[] | null, kubernetes?: unknown) => {
      let asked = false;
      answers["GET /setup/backups"] = () => {
        asked = true;
        return [
          200,
          {
            tracked: backups !== null,
            backups: backups ?? [],
            kubernetes,
            copiesChangeable: false,
          },
        ];
      };
      open("/setup");
      await screen.findByRole("heading", { name: /Sign-in for your team/ });
      await waitFor(() => expect(asked).toBe(true));
      await new Promise((settled) => setTimeout(settled, 50));
      const heading =
        backups === null
          ? screen.queryByRole("heading", { name: /Backups/ })
          : await screen.findByRole("heading", { name: /Backups/ });
      const text = heading?.closest("li")?.textContent ?? null;
      cleanup();
      return text;
    };

    expect(await step(null)).toBeNull(); // as on Kubernetes
    expect(await step([])).toMatch(/^6\. BackupsNo backup yet/);
    const good = await step([backup(2), backup(26 + 2)]);
    expect(good).toMatch(/^6\. Backupsdone.*The latest: 2h ago, 68 KB/);
    expect(await step([backup(27)])).toMatch(
      /is from 1d ago\. Do backups still run\? Their log: docker compose logs backup/,
    );
    const failed = await step([backup(1, "failed", ".failed"), backup(3)]);
    expect(failed).toMatch(/did not restore, so it does not count/);
    expect(failed).not.toMatch(/done/);

    const cluster = { namespace: "mill", release: "nm", deployment: "nm-nightmill-server" };
    const onKubernetes = await step([], cluster);
    expect(onKubernetes).toContain(
      "kubectl -n mill exec deploy/nm-nightmill-server -c backup -- sh /etc/nightmill/backup.sh now",
    );
    expect(onKubernetes).toContain("the Secret nm-nightmill-internal");
    expect(onKubernetes).toContain(
      "helm upgrade nm <chart> -n mill --reuse-values --set backup.restore=",
    );
    expect(onKubernetes).not.toContain("docker compose");
  });

  it("lets a person connect an assistant, saying the app's name is only what it claims", async () => {
    answers["GET /oauth/requests/req-1"] = () => [
      200,
      {
        client: "Claude Code",
        redirectUri: "http://localhost:51000/callback",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ];
    const decided: unknown[] = [];
    answers["POST /oauth/requests/req-1"] = ({ body }) => {
      decided.push(body);
      return [200, { redirect: "http://localhost:51000/callback?code=c&state=s" }];
    };
    const assign = vi.spyOn(away, "to").mockImplementation(() => {});
    open("/connect?request=req-1");
    const user = userEvent.setup();
    const asking = (await screen.findByText(/wants to act as you/)).textContent;
    expect(asking).toContain("Claude Code");
    expect(screen.getByText(/Any app can call itself/).textContent).toContain(
      "localhost, on this computer",
    );
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect((await screen.findByRole("status")).textContent).toContain("Allowed");
    expect(decided).toEqual([{ approve: true }]);
    expect(assign).toHaveBeenCalledWith("http://localhost:51000/callback?code=c&state=s");
    assign.mockRestore();
    cleanup();

    open("/connect?request=gone");
    expect((await screen.findByText(/No app waits here any more/)).textContent).toContain(
      "Connect again",
    );
  });

  it("shows what agents proposed, for administrators to start or dismiss", async () => {
    const followUp = (fields: Record<string, unknown> = {}) => ({
      id: "f1",
      title: "Count cache misses",
      body: "metrics.ts counts hits only.",
      status: "proposed",
      createdAt: AT,
      decidedAt: null,
      decidedBy: null,
      project: "shop",
      ticketId: "t1",
      ticket: "42",
      ticketTitle: "Cache",
      startedTicketId: null,
      startedTicket: null,
      mayStart: true,
      ...fields,
    });
    let followUps = [
      followUp(),
      followUp({
        id: "f2",
        title: "Pin the image",
        status: "started",
        startedTicketId: "t9",
        startedTicket: "follow-up-1",
        decidedBy: "Ada",
      }),
    ];
    answers["GET /tickets/t1"] = () => [200, detail()];
    answers["GET /runs/r1/log"] = () => [200, log([])];
    answers["GET /tickets/t1/follow-ups"] = () => [200, { followUps }];
    const started: unknown[] = [];
    answers["POST /tickets/t1/follow-ups/f1/start"] = () => {
      started.push("f1");
      followUps = [
        followUp({ status: "started", startedTicketId: "t8", startedTicket: "follow-up-2" }),
        ...followUps.slice(1),
      ];
      return [200, { ticket: "follow-up-2", ticketId: "t8" }];
    };
    open("/tickets/t1");
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: "Follow-ups" });
    expect(within(section).getByText(/Started as/).textContent).toContain("follow-up-1 by Ada");
    await user.click(within(section).getByRole("button", { name: "Count cache misses" }));
    expect(within(section).getByText("metrics.ts counts hits only.")).toBeDefined();
    await user.click(within(section).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(within(section).getAllByText(/Started as/)).toHaveLength(2));
    expect(started).toEqual(["f1"]);
    expect(within(section).queryByRole("button", { name: "Dismiss" })).toBeNull();
    cleanup();

    // On Home, those the person may start, from all their projects.
    answers["GET /follow-ups"] = () => [
      200,
      {
        followUps: [
          followUp({ id: "f3", title: "Add a test" }),
          followUp({ id: "f4", title: "Not mine", mayStart: false }),
        ],
      },
    ];
    open("/");
    const proposed = await screen.findByRole("region", { name: "Proposed follow-ups" });
    expect(within(proposed).getByRole("button", { name: "Add a test" })).toBeDefined();
    expect(within(proposed).queryByText("Not mine")).toBeNull();
    expect(within(proposed).getByRole("link", { name: "shop/42" })).toBeDefined();
  });

  it("lets a person sign in a command line after comparing its code", async () => {
    answers["GET /cli/logins/KDPQ-7XMR"] = () => [
      200,
      {
        name: "cli-ada-laptop",
        address: "203.0.113.5",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ];
    const decided: unknown[] = [];
    answers["POST /cli/logins/KDPQ-7XMR"] = ({ body }) => {
      decided.push(body);
      return [204, undefined];
    };
    open("/cli-login?code=KDPQ-7XMR");
    const user = userEvent.setup();
    const asking = (await screen.findByText(/wants to act as you/)).textContent;
    expect(asking).toContain("ada-laptop");
    expect(asking).toContain("203.0.113.5");
    expect(screen.getByText("KDPQ-7XMR")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect((await screen.findByRole("status")).textContent).toContain("is signed in");
    expect(decided).toEqual([{ approve: true }]);
    cleanup();

    open("/cli-login?code=ZZZZ-ZZZZ");
    expect((await screen.findByText(/No command line waits for this code/)).textContent).toContain(
      "nightmill login",
    );
    cleanup();

    // The Mac app, in its own window: that window stays signed in, and goes on into nightmill.
    answers["GET /cli/logins/MACA-PP12"] = () => [
      200,
      {
        name: "cli-nightmill-app-on-ada-s-macbook",
        address: "203.0.113.5",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ];
    answers["POST /cli/logins/MACA-PP12"] = () => [204, undefined];
    open("/cli-login?code=MACA-PP12");
    const app = (await screen.findByText(/wants to act as you/)).textContent;
    expect(app).toContain("The nightmill app on ada-s-macbook");
    expect(screen.getByText(/Does the app show/)).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "The nightmill app is signed in, and so is this window.",
    );
    expect(screen.getByRole("link", { name: "Go on to nightmill" }).getAttribute("href")).toBe("/");
  });

  it("keeps test recordings where and as long as an administrator says", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored: {},
      },
    ];
    answers["GET /setup/recordings"] = () => [
      200,
      { settings: { keepDays: 7 }, changeable: true, runs: 2, files: 3, bytes: 3 * 1024 ** 2 },
    ];
    const sent: unknown[] = [];
    answers["PUT /setup/recordings"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 1 }];
    };
    open("/setup");
    const user = userEvent.setup();
    const step = await screen.findByText(/until 7 days after the ticket is done or cancelled/);
    expect(step.textContent).toContain("on this server, in its git copies");
    expect(step.textContent).toContain("Now 3 files of 2 runs, 3");
    await user.click(screen.getByRole("button", { name: "Change…" }));
    const form = screen.getByRole("form", { name: "Keeping recordings" });
    const days = within(form).getByLabelText("Days to keep them after the ticket is over");
    await user.clear(days);
    await user.type(days, "30");
    await user.click(within(form).getByRole("button", { name: /WebDAV/ }));
    await user.type(
      within(form).getByLabelText("Address of the folder"),
      "https://dav.example.com/rec/",
    );
    await user.type(within(form).getByLabelText("User"), "mill");
    await user.type(within(form).getByLabelText("Password"), "pw");
    await user.click(within(form).getByRole("button", { name: "Check and save" }));
    expect((await screen.findByRole("status")).textContent).toContain("nightmill restarts");
    expect(sent).toEqual([
      {
        keepDays: 30,
        webdav: { url: "https://dav.example.com/rec/", user: "mill" },
        password: "pw",
      },
    ]);
  });

  it("sets up copies of the backups, and says how they go", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: {},
        stored: {},
      },
    ];
    const at = new Date(Date.now() - 2 * 3600_000).toISOString();
    const backups = [{ name: "nightmill-1.dump", kind: "backup", at, bytes: 70_000 }];
    answers["GET /setup/backups"] = () => [200, { tracked: true, backups, copiesChangeable: true }];
    const sent: unknown[] = [];
    answers["PUT /setup/backups/copies"] = ({ body }) => {
      sent.push(body);
      return (body as { secretAccessKey?: string }).secretAccessKey === "wrong"
        ? [400, { error: "copies cannot be written there: s3 answered 403 SignatureDoesNotMatch" }]
        : [200, { version: 1 }];
    };
    open("/setup");
    const user = userEvent.setup();
    await user.click(await screen.findByText("Copy the backups elsewhere"));
    // The storage first: it fills in its address and region.
    expect(screen.queryByLabelText("Address of the storage")).toBeNull();
    await user.click(screen.getByRole("button", { name: /STACKIT/ }));
    expect((screen.getByLabelText("Address of the storage") as HTMLInputElement).value).toBe(
      "https://object.storage.eu01.onstackit.cloud",
    );
    await user.type(screen.getByLabelText("Bucket"), "acme-backups");
    await user.type(screen.getByLabelText("Access key ID"), "AKIA1");
    await user.type(screen.getByLabelText("Secret access key"), "wrong");
    await user.click(screen.getByRole("button", { name: "Check and save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("SignatureDoesNotMatch");
    await user.clear(screen.getByLabelText("Secret access key"));
    await user.type(screen.getByLabelText("Secret access key"), "k3y");
    await user.click(screen.getByRole("button", { name: "Check and save" }));
    expect((await screen.findByRole("status")).textContent).toContain("Copies are set up");
    expect(sent.at(-1)).toEqual({
      s3: {
        endpoint: "https://object.storage.eu01.onstackit.cloud",
        region: "eu01",
        bucket: "acme-backups",
        prefix: "nightmill/",
        pathStyle: false,
      },
      keep: 30,
      accessKeyId: "AKIA1",
      secretAccessKey: "k3y",
    });
    cleanup();

    // Azure Blob Storage and WebDAV have fields of their own.
    open("/setup");
    await user.click(await screen.findByText("Copy the backups elsewhere"));
    await user.click(screen.getByRole("button", { name: /Azure Blob Storage/ }));
    expect(screen.queryByLabelText("Bucket")).toBeNull();
    await user.type(screen.getByLabelText("Storage account"), "acmebackups");
    await user.type(screen.getByLabelText("Container"), "nightmill");
    await user.type(screen.getByLabelText("SAS token"), "sv=1&sig=x");
    await user.click(screen.getByRole("button", { name: "Check and save" }));
    await screen.findByRole("status");
    expect(sent.at(-1)).toEqual({
      azure: { account: "acmebackups", container: "nightmill", prefix: "nightmill/" },
      keep: 30,
      sasToken: "sv=1&sig=x",
    });
    cleanup();
    open("/setup");
    await user.click(await screen.findByText("Copy the backups elsewhere"));
    await user.click(screen.getByRole("button", { name: /WebDAV/ }));
    await user.type(screen.getByLabelText("Address of the folder"), "https://dav.example.com/b/");
    await user.type(screen.getByLabelText("User"), "mill");
    await user.type(screen.getByLabelText("Password"), "p w");
    await user.click(screen.getByRole("button", { name: "Check and save" }));
    await screen.findByRole("status");
    expect(sent.at(-1)).toEqual({
      webdav: { url: "https://dav.example.com/b/", user: "mill" },
      keep: 30,
      password: "p w",
    });
    cleanup();

    // Set up: how the latest went, and copying now.
    const copies = {
      where: "s3://acme-backups/nightmill/",
      keep: 30,
      checkedAt: at,
      copies: [{ name: "nightmill-1.dump", at }],
    };
    let runs = 0;
    answers["POST /setup/backups/copies/run"] = () => {
      runs++;
      return [200, copies];
    };
    answers["GET /setup/backups"] = () => [
      200,
      {
        tracked: true,
        backups,
        copiesChangeable: true,
        copies: { ...copies, error: "s3 answered 403" },
      },
    ];
    open("/setup");
    const failing = (await screen.findByText(/could not be copied/)).closest("li");
    expect(failing?.textContent).toContain("s3://acme-backups/nightmill/");
    expect(failing?.textContent).not.toMatch(/^6\. Backupsdone/);
    cleanup();
    answers["GET /setup/backups"] = () => [
      200,
      { tracked: true, backups, copiesChangeable: true, copies },
    ];
    open("/setup");
    const fine = (await screen.findByText(/Copied to/)).closest("li");
    expect(fine?.textContent).toMatch(/^6\. Backupsdone/);
    expect(fine?.textContent).toContain("the latest 1 of 30 are kept there");
    await user.click(screen.getByRole("button", { name: "Copy now" }));
    await waitFor(() => expect(runs).toBe(1));
  });

  it("adds a project, and links the pull request with factory.yaml", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 1,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: { scm: "store", projects: "default" },
        settings: { scm: { github: { appId: "42" } }, projects: [] },
        stored: {},
      },
    ];
    answers["GET /setup/repositories"] = () => [
      200,
      {
        repositories: [
          { scm: "github", repository: "github.com/acme/My_Shop", private: true, project: null },
          { scm: "github", repository: "github.com/acme/blog", private: false, project: "blog" },
        ],
      },
    ];
    const sent: unknown[] = [];
    answers["POST /projects"] = ({ body }) => {
      sent.push(body);
      return [200, { slug: "my-shop", pullRequest: "https://github.com/acme/My_Shop/pull/3" }];
    };
    open("/setup");
    const user = userEvent.setup();
    const select = await screen.findByLabelText("Repository");
    await vi.waitFor(() =>
      expect(screen.getByRole("option", { name: "acme/My_Shop (private)" })).toBeTruthy(),
    );
    // The one with a project already is not offered.
    expect(screen.queryByRole("option", { name: /blog/ })).toBeNull();
    await user.selectOptions(select, "github.com/acme/My_Shop");
    expect((screen.getByLabelText("Short name") as HTMLInputElement).value).toBe("my-shop");
    await user.click(screen.getByLabelText(/Story first/));
    await user.click(screen.getByLabelText(/Small changes merge by themselves/));
    await user.type(screen.getByLabelText(/Budget per month/), "50");
    await user.click(screen.getByRole("button", { name: "Add project" }));
    const link = await screen.findByRole("link", { name: "pull request with factory.yaml" });
    expect(link.getAttribute("href")).toBe("https://github.com/acme/My_Shop/pull/3");
    expect(sent).toEqual([
      {
        repository: "github.com/acme/My_Shop",
        scm: "github",
        slug: "my-shop",
        tracker: "issues",
        preset: "story",
        autonomy: "low",
        monthUsd: 50,
      },
    ]);
  });

  it("adds a project with Jira as its tracker, storing the token first", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 1,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: { scm: "store", projects: "default" },
        settings: { scm: { bitbucket: { workspace: "acme" } }, projects: [] },
        stored: {},
      },
    ];
    answers["GET /setup/repositories"] = () => [
      200,
      {
        repositories: [
          { scm: "bitbucket", repository: "bitbucket.org/acme/shop", private: true, project: null },
        ],
      },
    ];
    answers["GET /secrets/jira_api_token"] = () => [
      200,
      { name: "jira_api_token", available: true, stored: false, file: false, updatedAt: null },
    ];
    const calls: string[] = [];
    const sent: unknown[] = [];
    answers["PUT /secrets/jira_api_token"] = ({ body }) => {
      calls.push(`secret ${(body as { value: string }).value}`);
      return [204, null];
    };
    answers["POST /projects"] = ({ body }) => {
      calls.push("project");
      sent.push(body);
      return [200, { slug: "shop", pullRequest: null }];
    };
    open("/setup");
    const user = userEvent.setup();
    const select = await screen.findByLabelText("Repository");
    await vi.waitFor(() =>
      expect(screen.getByRole("option", { name: "acme/shop (private)" })).toBeTruthy(),
    );
    await user.selectOptions(select, "bitbucket.org/acme/shop");
    // Bitbucket has no issues nightmill reads: files in the repository unless another is chosen.
    expect(screen.queryByLabelText(/issues of the repository/i)).toBeNull();
    expect(screen.getByLabelText(/Files in the repository/)).toHaveProperty("checked", true);
    await user.click(screen.getByLabelText(/Jira issues/));
    await user.type(screen.getByLabelText(/Address of the site/), "https://acme.atlassian.net");
    await user.type(screen.getByLabelText(/Project key/), "SHOP");
    await user.type(screen.getByLabelText(/Email of the account/), "bot@acme.com");
    await waitFor(() =>
      expect(screen.getByLabelText(/^API token/)).toHaveProperty("required", true),
    );
    await user.type(screen.getByLabelText(/^API token/), "atlassian-token-123");
    await user.click(screen.getByRole("button", { name: "Add project" }));
    await screen.findByText(/has a factory.yaml already/);
    expect(calls).toEqual(["secret atlassian-token-123", "project"]);
    expect(sent).toMatchObject([
      {
        repository: "bitbucket.org/acme/shop",
        scm: "bitbucket",
        tracker: "jira",
        trackerWith: { url: "https://acme.atlassian.net", project: "SHOP", email: "bot@acme.com" },
      },
    ]);
  });

  it("narrows a long list of repositories by search", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 1,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: { scm: "store" },
        settings: { scm: { github: { appId: "42" } }, projects: [] },
        stored: {},
      },
    ];
    const names = ["shop-api", "shop-web", ...Array.from({ length: 10 }, (_, i) => `tool-${i}`)];
    answers["GET /setup/repositories"] = () => [
      200,
      {
        repositories: names.map((name) => ({
          scm: "github",
          repository: `github.com/acme/${name}`,
          private: false,
          project: null,
        })),
      },
    ];
    open("/setup");
    const user = userEvent.setup();
    const search = await screen.findByLabelText("Search the repositories");
    const options = () => within(screen.getByLabelText("Repository")).getAllByRole("option");
    await vi.waitFor(() => expect(options()).toHaveLength(13));
    await user.type(search, "SHOP web");
    expect(options().map((option) => option.textContent)).toEqual([
      "Choose a repository",
      "acme/shop-web",
    ]);
    await user.selectOptions(screen.getByLabelText("Repository"), "github.com/acme/shop-web");
    await user.clear(search);
    await user.type(search, "nothing");
    // The chosen one stays.
    expect(options()).toHaveLength(2);
  });

  it("sets up sign-in through the company's provider", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        version: 0,
        locked: false,
        fromFile: false,
        ignored: [],
        sources: {},
        settings: { scm: {}, projects: [] },
        stored: {},
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /setup/login"] = ({ body }) => {
      sent.push(body);
      return (body as { oidc: { issuer: string } }).oidc.issuer.includes("down")
        ? [400, { error: "cannot reach the provider: fetch failed" }]
        : [200, { version: 1 }];
    };
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    open("/setup");
    const user = userEvent.setup();
    // First whose accounts: Keycloak fills in its name and how it sends groups.
    await user.click(await screen.findByRole("button", { name: /Keycloak/ }));
    expect(await screen.findByText(/\/api\/v1\/login\/oidc\/callback$/)).toBeTruthy();
    expect(screen.getByText(/Group Membership/)).toBeTruthy();
    expect((screen.getByLabelText("Name on the login button") as HTMLInputElement).value).toBe(
      "Keycloak",
    );
    await user.type(screen.getByLabelText("Issuer address"), "https://down.example.com");
    await user.type(screen.getByLabelText("Client ID"), "nightmill");
    await user.type(screen.getByLabelText("Client secret"), "s3cret");
    await user.type(
      screen.getByLabelText("Groups of the administrators"),
      "nightmill-admins, platform",
    );
    await user.type(
      await screen.findByLabelText("Groups of the role Product owner (optional)"),
      "product",
    );
    await user.selectOptions(
      screen.getByLabelText("Everyone else the provider lets in"),
      "gets the role Stakeholder",
    );
    await user.click(screen.getByRole("button", { name: "Save sign-in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "cannot reach the provider: fetch failed",
    );

    const issuer = screen.getByLabelText("Issuer address");
    await user.clear(issuer);
    await user.type(issuer, "https://login.example.com/realms/acme");
    await user.click(screen.getByRole("button", { name: "Save sign-in" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/Sign-in is set up/);
    expect(sent.at(-1)).toEqual({
      oidc: {
        name: "Keycloak",
        issuer: "https://login.example.com/realms/acme",
        clientId: "nightmill",
        publicClient: false,
        trustEmail: false,
        groupsClaim: "groups",
        roles: {
          admin: ["group:nightmill-admins", "group:platform"],
          "product-owner": ["group:product"],
          stakeholder: ["everyone"],
        },
      },
      clientSecret: "s3cret",
    });
  });

  it("keeps model access beside the models, and the checklist leads there", async () => {
    answers["GET /setup/model"] = () => [
      200,
      {
        sealingKey: "k",
        credentials: { anthropic: { name: "anthropic_api_key", source: "sealed" } },
      },
    ];
    open("/setup");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: "See and change them" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Model access" })).toBeTruthy();
    expect(await screen.findByText("Ready to use")).toBeTruthy();
    // A tab of Models, between the models and their prices.
    const tabs = screen.getByRole("navigation", { name: "Models" });
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Models", "Model access", "Prices"]);
  });

  it("seals the model key in the browser, so that only the egress proxy can read it", async () => {
    const proxy = await SealingKey.fromPem((await newSealingKey()).privateKey);
    let stored = false;
    answers["GET /setup/model"] = () => [
      200,
      {
        sealingKey: proxy.publicKey,
        credentials: {
          anthropic: { name: "anthropic_api_key", source: stored ? "sealed" : "missing" },
        },
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /setup/model/anthropic_api_key"] = ({ body }) => {
      sent.push(body);
      stored = true;
      return [204, undefined];
    };
    open("/model-access");
    const user = userEvent.setup();
    // Nothing to fill in before a provider is chosen: the key of one not chosen is not asked for.
    const anthropic = await screen.findByRole("button", { name: /Anthropic API/ });
    expect(screen.queryByLabelText("Anthropic API key")).toBeNull();
    await user.click(anthropic);
    expect(anthropic.getAttribute("aria-pressed")).toBe("true");
    await user.type(await screen.findByLabelText("Anthropic API key"), "sk-ant-secret");
    await user.click(screen.getByRole("button", { name: "Store" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "Stored. Only the egress proxy can read it.",
    );
    expect(JSON.stringify(sent)).not.toContain("sk-ant-secret");
    const { sealed } = sent[0] as { sealed: unknown };
    expect(await proxy.open("anthropic_api_key", sealed)).toBe("sk-ant-secret");
    expect(await screen.findByText("entered here")).toBeTruthy();
    expect(screen.getByLabelText("Replace the Anthropic API key")).toBeTruthy();
  });

  it("adds a model of your own, and seals its key together with its address", async () => {
    const proxy = await SealingKey.fromPem((await newSealingKey()).privateKey);
    const managed: Record<string, unknown> = {};
    let stored = false;
    const seal = "ollama_api_key for http://ollama:11434/v1";
    answers["GET /setup/model"] = () => [
      200,
      {
        sealingKey: proxy.publicKey,
        allowSubscription: false,
        managed,
        credentials: {
          anthropic: { name: "anthropic_api_key", source: "file" },
          ...("ollama" in managed
            ? { ollama: { name: "ollama_api_key", source: stored ? "sealed" : "missing", seal } }
            : {}),
        },
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /setup/model/providers/ollama"] = ({ body }) => {
      managed.ollama = body;
      return [204, undefined];
    };
    answers["PUT /setup/model/ollama_api_key"] = ({ body }) => {
      sent.push(body);
      stored = true;
      return [204, undefined];
    };
    open("/model-access");
    const user = userEvent.setup();
    // Anthropic is in the config file, with its key; a subscription the operator has not allowed.
    expect((await screen.findByRole("button", { name: /Anthropic API/ })).textContent).toContain(
      "set up",
    );
    expect(
      (screen.getByRole("button", { name: /Claude subscription/ }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: /Your own model/ }));
    await user.type(screen.getByLabelText("Name"), "ollama");
    await user.type(screen.getByLabelText("Address"), "http://ollama:11434/v1");
    await user.click(screen.getByLabelText("It asks for an API key"));
    await user.click(screen.getByRole("button", { name: "Add Your own model" }));
    expect(managed.ollama).toEqual({
      kind: "custom",
      upstream: "http://ollama:11434/v1",
      credential: "api-key",
    });

    await user.type(await screen.findByLabelText("API key"), "ollama-secret");
    await user.click(screen.getByRole("button", { name: "Store" }));
    await screen.findByText("Stored. Only the egress proxy can read it.");
    const { sealed } = sent[0] as { sealed: unknown };
    expect(await proxy.open(seal, sealed)).toBe("ollama-secret");
    await expect(proxy.open("ollama_api_key", sealed)).rejects.toThrow();
  });

  it("sets up Vertex AI on global unless a region is chosen", async () => {
    const proxy = await SealingKey.fromPem((await newSealingKey()).privateKey);
    const managed: Record<string, unknown> = {};
    answers["GET /setup/model"] = () => [
      200,
      { sealingKey: proxy.publicKey, allowSubscription: false, managed, credentials: {} },
    ];
    answers["PUT /setup/model/providers/vertex"] = ({ body }) => {
      managed.vertex = body;
      return [204, undefined];
    };
    open("/model-access");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Google Vertex AI/ }));
    expect((screen.getByLabelText("Region") as HTMLInputElement).value).toBe("global");
    await user.type(screen.getByLabelText("Google Cloud project"), "shop-prod");
    await user.click(screen.getByRole("button", { name: "Add Google Vertex AI" }));
    expect(managed.vertex).toEqual({ kind: "vertex", project: "shop-prod", region: "global" });
  });

  it("shows the API as the instance describes it, and finds routes", async () => {
    const operation = (fields: Record<string, unknown>) => ({
      operationId: "x",
      description: "",
      "x-nightmill-role": "viewer",
      "x-nightmill-token": false,
      ...fields,
    });
    answers["GET /openapi.json"] = () => [
      200,
      {
        openapi: "3.1.0",
        info: { title: "nightmill", version: "0.4.0" },
        paths: {
          "/api/v1/tickets": {
            get: operation({ tags: ["Tickets"], summary: "Tickets", "x-nightmill-token": true }),
          },
          "/api/v1/tokens": {
            post: operation({
              tags: ["People"],
              summary: "Makes an API token",
              "x-nightmill-role": "admin",
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        name: { type: "string", pattern: "^[a-z]+$" },
                        days: { type: "integer", minimum: 1, maximum: 366 },
                        note: { type: "string" },
                      },
                      required: ["name", "days"],
                    },
                  },
                },
              },
            }),
          },
        },
      },
    ];
    open("/api-reference");
    const user = userEvent.setup();
    const tokens = await screen.findByRole("region", { name: "People" });
    expect(tokens.textContent).toContain("admin");
    expect(screen.getByRole("region", { name: "Tickets" }).textContent).toContain("token");
    await user.click(screen.getByText("Makes an API token"));
    expect(tokens.textContent).toContain("integer, 1 to 366");
    expect(tokens.textContent).toContain("note (optional)");
    await user.type(screen.getByLabelText("Find a route"), "post tokens");
    expect(screen.queryByRole("region", { name: "Tickets" })).toBeNull();
    expect(screen.getByRole("link", { name: "Download openapi.json" }).getAttribute("href")).toBe(
      "/api/v1/openapi.json",
    );
  });

  it("shows the setup only to administrators", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "reviewer" }];
    open("/setup");
    expect(await screen.findByText("Only an administrator can set up nightmill.")).toBeTruthy();
    // Nor the organization's pages in the sidebar.
    expect(screen.queryByRole("link", { name: "Projects" })).toBeNull();
  });

  it("offers only what a role may do", async () => {
    answers["GET /runs/r1/log"] = () => [200, log([])];
    // Whether one decides this gate, the server says; its roles or the gate's approvers decide.
    const buttons = async (role: SessionView["role"], decide = role !== "viewer") => {
      const waiting = ticket({ status: "waiting", phase: "gate", may: { decide, answer: false } });
      answers["GET /tickets/t1"] = () => [200, detail(waiting)];
      answers["GET /session"] = () => [200, { ...USER, role }];
      open("/tickets/t1");
      await screen.findByRole("heading", { name: "Add a cart" });
      const names = screen.getAllByRole("button").map(({ textContent }) => textContent);
      cleanup();
      return names.filter((name) => name?.endsWith("…"));
    };
    expect(await buttons("viewer")).toEqual([]);
    expect(await buttons("reviewer")).toEqual(["Approve…", "Request changes…"]);
    expect(await buttons("admin")).toEqual(["Approve…", "Request changes…", "Cancel ticket…"]);
    // A product owner at a code gate.
    expect(await buttons("reviewer", false)).toEqual([]);
  });

  it("asks again when the session has ended", async () => {
    answers["GET /tickets"] = () => [401, { error: "sign in first" }];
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
    await userEvent.click(screen.getByRole("button", { name: "Account: Jo" }));
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByLabelText("Password");
    const kept = client.getQueryCache().getAll();
    expect(kept.map(({ queryKey }) => queryKey)).toEqual([["session"], ["login"]]);
  });

  it("says so if the server cannot be reached, instead of asking for a login", async () => {
    answers["GET /session"] = () => [403, { error: "no" }];
    open("/");
    expect((await screen.findByRole("alert")).textContent).toContain("Cannot reach nightmill");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
});

describe("tickets of many projects", () => {
  it("finds the project by typing, once there are too many for a list", async () => {
    answers["GET /projects"] = () => [
      200,
      {
        projects: Array.from({ length: 12 }, (_, index) => ({
          slug: `p${index}`,
          name: index === 7 ? "Payments API" : `Project ${index}`,
          repositoryUrl: null,
          tickets: { open: 0, running: 0, waiting: 0, done: 0 },
          costMicroUsd: 0,
          budgets: [],
          removed: false,
        })),
      },
    ];
    const { router } = open("/board");
    // A field to type in, not a list to scroll.
    const field = await waitFor(() => {
      const found = screen.getByRole("combobox", { name: "Project" });
      expect(found.tagName).toBe("INPUT");
      return found;
    });
    await userEvent.type(field, "payments api");
    await waitFor(() => expect(router.state.location.search).toEqual({ project: "p7" }));
    await userEvent.clear(field);
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });
});

describe("shell", () => {
  it("keeps the theme one chooses in the account menu, and closes it with Escape", async () => {
    open("/board");
    const user = userEvent.setup();
    const account = await screen.findByRole("button", { name: "Account: Jo" });
    await user.click(account);
    // The system's, until one chooses.
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "System" }).checked).toBe(true);
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("nightmill-theme")).toBe("dark");
    await user.click(screen.getByRole("radio", { name: "System" }));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.getItem("nightmill-theme")).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("radio", { name: "Dark" })).toBeNull();
    expect(document.activeElement).toBe(account);
  });

  it("says which version this is, and offers a reload when the page is older than the server", async () => {
    const versions = async () => {
      cleanup();
      open("/board");
      await userEvent.click(await screen.findByRole("button", { name: "Account: Jo" }));
      return screen.getByLabelText("Versions");
    };
    expect((await versions()).textContent).toBe("nightmill dev");
    answers["GET /session"] = () => [200, { ...USER, version: "1.2.0" }];
    const newer = await versions();
    expect(newer.textContent).toContain("nightmill 1.2.0");
    expect(within(newer).getByRole("button", { name: "Reload" })).toBeTruthy();
    // In the Mac app, its own version too.
    window.nightmillAppVersion = "1.1.0";
    expect((await versions()).textContent).toContain("Mac app 1.1.0");
    delete window.nightmillAppVersion;
  });

  it("offers the Mac app on a Mac, but not in the app's own window", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const menu = async () => {
      cleanup();
      open("/board");
      await userEvent.click(await screen.findByRole("button", { name: "Account: Jo" }));
      return screen.queryByRole("link", { name: "Download the Mac app" });
    };
    try {
      const download = await menu();
      expect(download?.getAttribute("href")).toBe(
        "https://github.com/JeremiasEh/nightmill/releases/latest/download/nightmill-macos.dmg",
      );
      expect(screen.getByRole("link", { name: "How to install the Mac app" })).toBeTruthy();
      (window as { nightmillApp?: boolean }).nightmillApp = true;
      expect(await menu()).toBeNull();
      delete (window as { nightmillApp?: boolean }).nightmillApp;
      platform.mockReturnValue("Linux x86_64");
      expect(await menu()).toBeNull();
    } finally {
      platform.mockRestore();
      delete (window as { nightmillApp?: boolean }).nightmillApp;
    }
  });

  it("shows a section's pages as tabs, and the sidebar in a drawer on small screens", async () => {
    open("/quality");
    const user = userEvent.setup();
    const tabs = await screen.findByRole("navigation", { name: "Reports" });
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((tab) => [tab.textContent, tab.getAttribute("aria-current")]),
    ).toEqual([
      ["Delivery", null],
      ["Quality", "page"],
      ["Costs", null],
    ]);
    await user.click(screen.getByRole("button", { name: "Open the menu" }));
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    await user.click(within(drawer).getByRole("link", { name: "Tickets" }));
    // Going somewhere closes it.
    await screen.findByRole("heading", { name: "Tickets" });
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
  });

  it("asks an administrator to finish the setup until it is", async () => {
    answers["GET /onboarding"] = () => [200, { answers: {}, finishedAt: null }];
    open("/board");
    expect(await screen.findByRole("link", { name: /Finish the setup/ })).toBeTruthy();
  });
});

describe("account", () => {
  it("changes the password, after checking what can be checked here", async () => {
    const sent: unknown[] = [];
    answers["POST /password"] = ({ body }) => {
      sent.push(body);
      return (body as { current: string }).current === "right"
        ? [204]
        : [403, { error: "the current password is wrong" }];
    };
    open("/");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Account: Jo" }));
    await user.click(screen.getByRole("link", { name: "Your account" }));
    const type = async (label: string, text: string) => {
      const field = await screen.findByLabelText(label);
      await user.clear(field);
      await user.type(field, text);
    };
    const submit = () => user.click(screen.getByRole("button", { name: "Change password" }));

    await type("Current password", "wrong");
    await type("New password", "a long sentence of mine");
    await type("New password again", "a long sentence of mime");
    await submit();
    expect((await screen.findByRole("alert")).textContent).toContain("not the same");
    expect(sent).toEqual([]);

    await type("New password again", "a long sentence of mine");
    await submit();
    await screen.findByText("the current password is wrong");

    await type("Current password", "right");
    await submit();
    await screen.findByText(/Your password is changed/);
    expect(sent.at(-1)).toEqual({ current: "right", password: "a long sentence of mine" });
    expect(screen.getByLabelText<HTMLInputElement>("New password").value).toBe("");
  });
});

describe("push messages", () => {
  it("lists the person's devices, tries them and removes one", async () => {
    let subscriptions = [
      {
        id: "p1",
        label: "iPhone · Safari",
        createdAt: "2026-12-01T10:00:00.000Z",
        lastSentAt: null,
      },
    ];
    const removed: string[] = [];
    answers["GET /push"] = () => [200, { publicKey: "BKey", subscriptions }];
    answers["POST /push/test"] = () => [200, { sent: 1, failed: 0 }];
    answers["DELETE /push/subscriptions/p1"] = () => {
      removed.push("p1");
      subscriptions = [];
      return [204, undefined];
    };
    open("/account");
    const section = await screen.findByRole("region", { name: "On your phone" });
    // This browser (jsdom) has no push: it says so, and the phone can still be tried and removed.
    expect(section.textContent).toContain("This browser cannot get push messages.");
    const devices = within(section).getByRole("list", { name: "Your devices" });
    expect(devices.textContent).toContain("iPhone · Safari");
    await userEvent.click(within(section).getByRole("button", { name: "Send a test message" }));
    expect((await within(section).findByRole("status")).textContent).toBe("Sent to your device.");
    await userEvent.click(within(devices).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removed).toEqual(["p1"]));
    await waitFor(() =>
      expect(within(section).queryByRole("list", { name: "Your devices" })).toBeNull(),
    );
  });

  it("says when the instance cannot send them, and what an iPhone needs", async () => {
    answers["GET /push"] = () => [200, { publicKey: null, subscriptions: [] }];
    open("/account");
    expect((await screen.findByRole("region", { name: "On your phone" })).textContent).toContain(
      "Push messages are off on this instance",
    );
    cleanup();
    answers["GET /push"] = () => [200, { publicKey: "BKey", subscriptions: [] }];
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
      );
    open("/account");
    expect((await screen.findByRole("region", { name: "On your phone" })).textContent).toContain(
      "Add to Home Screen",
    );
    agent.mockRestore();
  });

  it("names devices plainly, and puts tickets aside until a time people expect", () => {
    expect(
      deviceLabel(
        "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
      ),
    ).toBe("Android · Chrome");
    expect(
      deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) Version/18.2 Safari/605.1.15"),
    ).toBe("Mac · Safari");
    // A Wednesday afternoon: in an hour, Thursday at 9, Monday at 9.
    const wednesday = new Date(2026, 11, 30, 15, 30);
    expect(laterOf("hour", wednesday)).toEqual(new Date(2026, 11, 30, 16, 30));
    expect(laterOf("tomorrow", wednesday)).toEqual(new Date(2026, 11, 31, 9));
    expect(laterOf("monday", wednesday)).toEqual(new Date(2027, 0, 4, 9));
    // On a Monday, next Monday.
    expect(laterOf("monday", new Date(2027, 0, 4, 8))).toEqual(new Date(2027, 0, 11, 9));
  });
});

describe("search", () => {
  it("finds a setting on another admin page, and leads to its section", async () => {
    answers["GET /agents"] = () => [
      200,
      {
        agents: [
          {
            name: "developer",
            plugin: "claude-code",
            credential: "api-key",
            maxBudgetUsd: null,
            otherModels: null,
            model: null,
            maxRuns: null,
            instructions: null,
            mcp: [],
            skills: [],
            settings: [],
            projects: [],
          },
        ],
        plugins: [],
        missingImages: [],
        versions: { "claude-code": "2.1.341" },
        changeable: true,
        source: "store",
      },
    ];
    open("/agents");
    const user = userEvent.setup();
    // Which version of its harness the agent runs.
    expect(await screen.findByText("Claude Code 2.1.341")).toBeTruthy();
    // `/` opens the search from anywhere on the page, with the focus in its field.
    await user.keyboard("/");
    const dialog = await screen.findByRole("dialog", { name: "Search or go to" });
    const search = within(dialog).getByRole("combobox");
    expect(document.activeElement).toBe(search);
    await user.type(search, "subscripti");
    const options = within(dialog).getAllByRole("option");
    expect(options[0]?.textContent).toBe("Model accessModels");
    // The agents, too, by their name.
    await user.clear(search);
    await user.type(search, "agent developer");
    expect(await within(dialog).findByRole("option", { name: /Agent developer/ })).toBeTruthy();
    // Pages, by name or what they are for.
    await user.clear(search);
    await user.type(search, "quality");
    expect(within(dialog).getAllByRole("option")[0]?.textContent).toBe("QualityReports");
    // And the tickets that are open.
    answers["GET /tickets"] = () => [200, { tickets: [ticket()], more: false }];
    await user.clear(search);
    await user.type(search, "cart");
    expect(await within(dialog).findByRole("option", { name: /Add a cart/ })).toBeTruthy();
    await user.clear(search);
    await user.type(search, "nothing like it");
    expect(within(dialog).getByText("Nothing found for “nothing like it”.")).toBeTruthy();
    // Escape closes it.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Search or go to/ }));
    await user.type(within(screen.getByRole("dialog")).getByRole("combobox"), "sso");
    await user.keyboard("{Enter}");
    // On the Setup page, at the sign-in, which has the focus.
    await screen.findByRole("heading", { name: "Setup checklist" });
    await vi.waitFor(() => expect(document.activeElement?.id).toBe("sign-in"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("finds no settings for those who are not administrators", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "reviewer" }];
    open("/board");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Tickets" });
    await user.keyboard("{Control>}k{/Control}");
    const dialog = within(screen.getByRole("dialog", { name: "Search or go to" }));
    await user.type(dialog.getByRole("combobox"), "sso");
    expect(dialog.getByText("Nothing found for “sso”.")).toBeTruthy();
    await user.clear(dialog.getByRole("combobox"));
    await user.type(dialog.getByRole("combobox"), "costs");
    expect(dialog.getAllByRole("option")[0]?.textContent).toBe("CostsReports");
  });
});

/** The egress proxy with an API key, a subscription and OpenAI, all set up here. */
const MODEL_ACCESS = {
  credentials: {
    anthropic: { name: "anthropic_api_key", source: "sealed" },
    claude: { name: "claude_oauth_token", source: "sealed" },
    openai: { name: "openai_api_key", source: "sealed" },
  },
  managed: {
    anthropic: { kind: "anthropic" },
    claude: { kind: "anthropic", credential: "oauth" },
    openai: { kind: "openai" },
  },
  allowSubscription: true,
};

describe("people", () => {
  it("shows the company's agents, and adds, changes and removes them", async () => {
    const agents = [
      {
        name: "developer",
        plugin: "claude-code",
        credential: "oauth",
        maxBudgetUsd: 5,
        otherModels: null,
        model: null,
        maxRuns: 2,
        instructions: "You build web shops.",
        mcp: ["docs"],
        skills: [],
        settings: ["smallModel"],
        projects: ["shop"],
      },
      {
        name: "local",
        plugin: "opencode",
        credential: null,
        maxBudgetUsd: null,
        otherModels: null,
        model: "ollama/qwen3-coder",
        maxRuns: null,
        instructions: null,
        mcp: [],
        skills: [],
        settings: [],
        projects: [],
      },
    ];
    answers["GET /agents"] = () => [
      200,
      {
        agents,
        plugins: ["claude-code", "opencode", "codex", "gemini-cli"],
        missingImages: ["codex", "gemini-cli"],
        changeable: true,
        source: "store",
      },
    ];
    answers["GET /setup/model"] = () => [200, MODEL_ACCESS];
    // The company's MCP servers and skills an agent can always have.
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [
          { name: "notes", description: "Release notes", text: "Write them.", required: false },
        ],
        mcp: ["docs", "issues"],
        minimum: {
          gate: "auto",
          autoApprove: "medium",
          autoMerge: true,
          stages: [],
          suites: {},
          fixedAgents: false,
        },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        groups: [],
        projects: [],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    for (const name of ["developer", "reviewer", "codex", "gemini"]) {
      answers[`PUT /agents/${name}`] = ({ body }) => {
        sent.push({ name, body });
        return [200, { version: 3, restart: true }];
      };
    }
    let removed = false;
    answers["DELETE /agents/local"] = () => {
      removed = true;
      return [200, { version: 4, restart: true }];
    };
    open("/agents");
    const user = userEvent.setup();
    const developer = await screen.findByRole("region", { name: "developer" });
    expect(developer.textContent).toContain("Agent harnessClaude Code");
    expect(developer.textContent).toContain("Signs in withClaude subscription");
    expect(developer.textContent).toContain("not run: Claude models only");
    expect(developer.textContent).toContain("stops at $5");
    expect(developer.textContent).toContain("Modelthe project's default");
    expect(developer.textContent).toContain("At onceat most 2 runs");
    expect(developer.textContent).toContain("InstructionsYou build web shops.");
    expect(developer.textContent).toContain("Always hasMCP docs");
    expect(developer.textContent).toContain("shop");
    // Used by a project: it stays.
    expect(within(developer).getByRole("button", { name: "Remove" })).toHaveProperty(
      "disabled",
      true,
    );

    await user.click(within(developer).getByRole("button", { name: "Change" }));
    // Both are set up: a choice, with what it has chosen.
    expect(within(developer).getByLabelText<HTMLInputElement>(/Claude subscription/).checked).toBe(
      true,
    );
    // OpenAI is set up, and its models need OpenCode: it says so.
    expect(developer.textContent).toContain(
      "Set up under Model access: openai, whose models need it.",
    );
    const budget = within(developer).getByLabelText("Stops a run at (USD)");
    await user.clear(budget);
    // What it always has: the instructions, and the policies' servers and skills.
    expect(within(developer).getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe(
      "You build web shops.",
    );
    expect(within(developer).getByLabelText<HTMLInputElement>("docs").checked).toBe(true);
    await user.click(within(developer).getByLabelText("issues"));
    await user.click(within(developer).getByLabelText("notes"));
    await user.click(within(developer).getByLabelText("Run other models with OpenCode"));
    await user.click(within(developer).getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/developer changed.*restarts/);

    await user.click(screen.getByRole("button", { name: /Add an agent/ }));
    const name = screen.getByLabelText<HTMLInputElement>("Name");
    // developer is taken: it suggests one after the harness.
    expect(name.value).toBe("claude");
    await user.clear(name);
    await user.type(name, "developer");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already");
    await user.clear(name);
    await user.type(name, "reviewer");
    await user.click(screen.getByText("Limit per run (optional)"));
    await user.type(screen.getByLabelText("Stops a run at (USD)"), "2");
    // The models set up under Model access, and the company's aliases.
    const model = screen.getByLabelText<HTMLSelectElement>("Model");
    const offered = [...model.options].map((option) => option.value);
    expect(offered[0]).toBe("");
    const picked = offered.find((value) => value.includes("/")) as string;
    await user.selectOptions(model, picked);
    await user.type(screen.getByLabelText("At most at once"), "3");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/reviewer added/);
    // Codex, whose image setup.sh has yet to build: named after it, and nothing more to set.
    await user.click(screen.getByRole("button", { name: /Add an agent/ }));
    await user.click(screen.getByRole("button", { name: /^Codex/ }));
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("codex");
    expect(screen.getByText(/no image for Codex yet/)).toBeTruthy();
    expect(screen.queryByLabelText("Stops a run at (USD)")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/codex added/);
    // Gemini CLI: Google's models on Vertex AI, which is not set up here.
    await user.click(screen.getByRole("button", { name: /Add an agent/ }));
    await user.click(screen.getByRole("button", { name: /^Gemini CLI/ }));
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("gemini");
    expect(screen.getByText(/no image for Gemini CLI yet/)).toBeTruthy();
    expect(screen.getByText(/vertex\/google\/gemini-2.5-pro/)).toBeTruthy();
    expect(screen.getByText(/Vertex AI is not set up under Model access yet/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/gemini added/);
    expect(sent).toEqual([
      {
        name: "developer",
        body: {
          plugin: "claude-code",
          credential: "oauth",
          maxBudgetUsd: null,
          otherModels: true,
          model: null,
          maxRuns: 2,
          instructions: "You build web shops.",
          mcp: ["docs", "issues"],
          skills: ["notes"],
        },
      },
      {
        name: "reviewer",
        // An API key while nobody chose; other models with OpenCode, as OpenAI is set up.
        body: {
          plugin: "claude-code",
          credential: "api-key",
          maxBudgetUsd: 2,
          otherModels: true,
          model: expect.stringContaining("/"),
          maxRuns: 3,
          instructions: null,
          mcp: [],
          skills: [],
        },
      },
      {
        name: "codex",
        body: {
          plugin: "codex",
          model: null,
          maxRuns: null,
          instructions: null,
          mcp: [],
          skills: [],
        },
      },
      {
        name: "gemini",
        body: {
          plugin: "gemini-cli",
          model: null,
          maxRuns: null,
          instructions: null,
          mcp: [],
          skills: [],
        },
      },
    ]);

    vi.spyOn(window, "confirm").mockReturnValue(true);
    const local = screen.getByRole("region", { name: "local" });
    expect(local.textContent).toContain("OpenCode");
    await user.click(within(local).getByRole("button", { name: "Remove" }));
    await screen.findByText(/local removed/);
    expect(removed).toBe(true);
  });

  it("signs a new agent in with the one Claude access set up, without asking", async () => {
    answers["GET /agents"] = () => [
      200,
      { agents: [], plugins: [], missingImages: [], changeable: true, source: "store" },
    ];
    answers["GET /setup/model"] = () => [
      200,
      {
        credentials: { claude: { name: "claude_oauth_token", source: "sealed" } },
        managed: { claude: { kind: "anthropic", credential: "oauth" } },
      },
    ];
    let sent: unknown;
    answers["PUT /agents/developer"] = ({ body }) => {
      sent = body;
      return [200, { version: 3, restart: true }];
    };
    open("/agents");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Add an agent/ }));
    expect(
      screen.getByText(/the one set up under Models → Model access/).parentElement?.textContent,
    ).toBe("Claude subscription: the one set up under Models → Model access.");
    expect(screen.queryByRole("radio")).toBeNull();
    // Nothing needs OpenCode: it is off.
    expect(screen.getByLabelText<HTMLInputElement>("Run other models with OpenCode").checked).toBe(
      false,
    );
    await user.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/developer added/);
    expect(sent).toEqual({
      plugin: "claude-code",
      credential: "oauth",
      maxBudgetUsd: null,
      otherModels: false,
      model: null,
      maxRuns: null,
      // Without the policies, its servers and skills stay as they are.
      instructions: null,
    });
  });

  it("lists the projects with how they work, and changes what nightmill keeps", async () => {
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    answers["GET /projects"] = () => [
      200,
      {
        projects: [
          {
            slug: "shop",
            name: "shop",
            repositoryUrl: null,
            tickets: { running: 2, done: 5 },
            costMicroUsd: 1_500_000,
            budgets: [],
            removed: false,
          },
        ],
      },
    ];
    const project = {
      slug: "shop",
      name: null,
      repository: "github.com/acme/shop",
      url: "https://github.com/acme/shop",
      scm: "github",
      repositories: [],
      tracker: { plugin: "github", settings: false, issues: "github", with: null },
      factory: "factory.yaml",
      budget: { monthUsd: 50 },
      roles: { developer: ["group:shop"] },
      pipeline: {
        stages: [
          {
            name: "story",
            kind: "agent",
            gate: "review",
            approvers: [],
            gateKind: "requirements",
            agent: "developer",
            model: "anthropic/claude-opus-5-5",
            environments: [],
          },
          {
            name: "deploy",
            kind: "deploy",
            gate: null,
            approvers: [],
            gateKind: "deploy",
            agent: null,
            model: null,
            environments: [{ name: "production", gate: "manual" }],
          },
        ],
        autoApprove: "low",
        autoMerge: false,
        pullRequest: { failedChecks: false, comments: false },
        tasks: ["nightly"],
        limited: [],
        flow: null,
        flowRules: [
          {
            flow: "org://hotfix@2",
            when: "labels bug or hotfix",
            picture: {
              nodes: [
                { id: "@start", type: "start" },
                {
                  id: "fix",
                  type: "stage",
                  stage: { name: "fix", kind: "agent", detail: "developer" },
                },
                { id: "@end", type: "end" },
              ],
              edges: [],
            },
          },
        ],
        picture: {
          nodes: [
            { id: "@start", type: "start" },
            {
              id: "story",
              type: "stage",
              stage: { name: "story", kind: "agent", detail: "developer" },
            },
            {
              id: "deploy",
              type: "stage",
              stage: { name: "deploy", kind: "deploy", detail: "production" },
            },
            { id: "@end", type: "end" },
          ],
          edges: [
            { from: "@start", to: "story", on: "passed" },
            { from: "story", to: "deploy", on: "passed" },
            { from: "deploy", to: "@end", on: "passed" },
          ],
        },
      },
      problem: null,
    };
    const blog = {
      ...project,
      slug: "blog",
      repository: "github.com/acme/blog",
      url: "https://github.com/acme/blog",
      repositories: [
        {
          name: "api",
          repository: "github.com/acme/api",
          url: "https://github.com/acme/api",
          scm: null,
        },
      ],
      tracker: {
        plugin: "jira",
        settings: true,
        issues: "github",
        with: { url: "https://acme.atlassian.net", project: "BLOG", email: "bot@acme.com" },
      },
      budget: null,
      roles: {},
      pipeline: null,
      problem: "factory.yaml does not exist on main",
    };
    answers["GET /setup/projects"] = () => [
      200,
      { projects: [project, blog], changeable: true, source: "store" },
    ];
    answers["GET /setup/repositories"] = () => [
      200,
      {
        repositories: [
          { scm: "gitlab", repository: "gitlab.com/acme/design", private: true, project: null },
        ],
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /setup/projects/shop"] = ({ body }) => {
      sent.push(body);
      return [200, { restart: true }];
    };
    open("/projects");
    const user = userEvent.setup();
    const shop = await screen.findByRole("region", { name: "shop" });
    expect(within(shop).getByRole("link", { name: "github.com/acme/shop" })).toBeTruthy();
    expect(shop.textContent).toContain(
      "GitHub issues with the label nightmill · 2 open, $1.50 so far",
    );
    expect(shop.textContent).toContain("$50 a month");
    await waitFor(() => expect(shop.textContent).toContain("Developer: group:shop"));
    // How it works: in a sentence, then a card for each stage and one for the merge.
    expect(shop.textContent).toContain(
      "A ticket goes through 2 stages, then its pull request is merged. A person approves at each of them. nightmill approves changes up to low risk by itself.",
    );
    const flow = within(shop).getByRole("list", { name: "How shop works" });
    expect(within(flow).getByRole("listitem", { name: "story" }).textContent).toBe(
      "1storyThe agent developeranthropic/claude-opus-5-5Waits until a person approvesApproved by the roles that decide requirements",
    );
    expect(within(flow).getByRole("listitem", { name: "deploy" }).textContent).toContain(
      "production: a person does it and approves",
    );
    expect(flow.textContent).toContain("A person merges the pull request.");
    expect(within(shop).getByRole("link", { name: "nightly" }).getAttribute("href")).toBe("/tasks");
    // The flow as a picture, and that of each flow a rule chooses.
    await user.click(within(shop).getByRole("button", { name: "Show the flow as a picture" }));
    expect(
      await within(shop).findByRole("img", { name: "The flow: story, then deploy." }),
    ).toBeTruthy();
    expect(shop.textContent).toContain("org://hotfix@2 for tickets with the labels bug or hotfix");
    await user.click(within(shop).getByText("As a picture"));
    expect(await within(shop).findByRole("img", { name: "The flow: fix." })).toBeTruthy();
    const other = screen.getByRole("region", { name: "blog" });
    expect(within(other).getByRole("alert").textContent).toBe(
      "nightmill cannot read it: factory.yaml does not exist on main",
    );
    expect(within(other).getByText(/Its agents also read/).textContent).toBe(
      "Its agents also read github.com/acme/api (api).",
    );
    expect(within(shop).queryByText(/Its agents also read/)).toBeNull();

    await user.click(within(shop).getByRole("button", { name: "Change" }));
    await user.type(within(shop).getByLabelText("Name (optional)"), "The shop");
    await user.type(
      within(shop).getByLabelText("Pipeline file in the repository"),
      "ci/factory.yaml",
    );
    await user.selectOptions(within(shop).getByLabelText("Tickets"), "git");
    await user.type(within(shop).getByLabelText("Most per day, in US dollars (optional)"), "5");
    await user.clear(within(shop).getByLabelText("Most per month, in US dollars (optional)"));
    await user.type(
      within(shop).getByLabelText("Product owner"),
      "group:product, user:po@example.com",
    );
    // Other repositories: picked from what nightmill reaches, it is on that host.
    await user.click(within(shop).getByRole("button", { name: "Add a repository" }));
    await user.type(within(shop).getByLabelText("Name of repository 1"), "design");
    await user.type(within(shop).getByLabelText("Repository 1"), "gitlab.com/acme/design");
    await user.click(within(shop).getByRole("button", { name: "Add a repository" }));
    await user.type(within(shop).getByLabelText("Name of repository 2"), "api");
    await user.type(within(shop).getByLabelText("Repository 2"), "https://github.com/acme/api.git");
    await user.click(within(shop).getAllByLabelText("may change it")[1] as HTMLElement);
    // Protected acceptance tests: never an agent's, and so never one it changes.
    await user.click(within(shop).getAllByLabelText("hidden from agents")[0] as HTMLElement);
    await user.click(within(shop).getByRole("button", { name: "Save" }));
    expect((await within(shop).findByRole("status")).textContent).toMatch(/restarts/);
    expect(sent).toEqual([
      {
        name: "The shop",
        factory: "ci/factory.yaml",
        tracker: "git",
        budget: { dayUsd: 5 },
        roles: {
          stakeholder: [],
          "product-owner": ["group:product", "user:po@example.com"],
          developer: ["group:shop"],
          operations: [],
          viewer: [],
          reviewer: [],
        },
        repositories: {
          design: { repository: "gitlab.com/acme/design", scm: "gitlab", hidden: true },
          api: { repository: "github.com/acme/api", write: true },
        },
      },
    ]);
    // How it works is in factory.yaml: proposed as a pull request, only what changed.
    const proposals: unknown[] = [];
    answers["POST /setup/projects/shop/factory"] = ({ body }) => {
      proposals.push(body);
      return [
        200,
        { pullRequest: "https://github.com/acme/shop/pull/9", changes: ["story: gate auto"] },
      ];
    };
    await user.click(within(shop).getByRole("button", { name: "Propose changes…" }));
    const story = within(shop).getByRole("group", { name: "story" });
    // An agent's stage is never done by hand.
    expect(within(story).queryByRole("option", { name: "a person does it" })).toBeNull();
    await user.selectOptions(within(story).getByLabelText("Gate"), "auto");
    // Its model is chosen among those allowed: here, Claude's through the provider set up.
    const model = within(story).getByLabelText("Model");
    expect(model.tagName).toBe("SELECT");
    expect(model).toHaveProperty("value", "anthropic/claude-opus-5-5");
    expect(within(model).getByRole("option", { name: "anthropic/claude-sonnet-5-5" })).toBeTruthy();
    await user.selectOptions(within(shop).getByLabelText("Gate of production"), "review");
    await user.click(within(shop).getByLabelText(/Merges by itself/));
    await user.click(within(shop).getByRole("button", { name: "Propose as a pull request" }));
    expect(
      within(await within(shop).findByText(/Proposed as a pull request/)).getByRole("link")
        .textContent,
    ).toBe("https://github.com/acme/shop/pull/9");
    expect(proposals).toEqual([
      {
        stages: {
          story: { gate: "auto" },
          deploy: { environments: { production: "review" } },
        },
        risk: { autoMerge: true },
      },
    ]);
    // A way of working sets several of them at once; changing one by hand leaves it.
    expect(shop.textContent).toContain("Its own way of working.");
    await user.click(within(shop).getByRole("button", { name: "Propose changes…" }));
    const way = within(shop).getByRole("group", { name: "Way of working" });
    expect(
      within(way)
        .getAllByRole("radio")
        .some((radio) => (radio as HTMLInputElement).checked),
    ).toBe(false);
    await user.click(within(way).getByLabelText(/Low and medium risk merge by themselves/));
    expect(within(shop).getByLabelText(/Merges by itself/)).toHaveProperty("checked", true);
    expect(within(shop).getByLabelText("nightmill approves")).toHaveProperty("value", "medium");
    const storyGate = within(within(shop).getByRole("group", { name: "story" })).getByLabelText(
      "Gate",
    );
    await user.selectOptions(storyGate, "auto");
    expect(within(way).getByLabelText(/Low and medium risk/)).toHaveProperty("checked", false);
    await user.selectOptions(storyGate, "review");
    expect(within(way).getByLabelText(/Low and medium risk/)).toHaveProperty("checked", true);
    // What else sends the work back while the pull request waits.
    const follow = within(shop).getByRole("group", { name: "On the pull request" });
    await user.click(within(follow).getByLabelText(/Failed checks/));
    await user.click(within(shop).getByRole("button", { name: "Propose as a pull request" }));
    await waitFor(() => expect(proposals).toHaveLength(2));
    expect(proposals[1]).toEqual({
      risk: { autoApprove: "medium", autoMerge: true },
      pullRequest: { failedChecks: true },
    });

    // Jira's settings are changed here, with its token kept when none is typed in.
    answers["GET /secrets/jira_api_token"] = () => [
      200,
      { name: "jira_api_token", available: true, stored: true, file: false, updatedAt: null },
    ];
    answers["PUT /setup/projects/blog"] = ({ body }) => {
      sent.push(body);
      return [200, { restart: true }];
    };
    await user.click(within(other).getByRole("button", { name: "Change" }));
    expect(within(other).getByLabelText("Tickets")).toHaveProperty("value", "jira");
    expect(within(other).getByLabelText(/Project key/)).toHaveProperty("value", "BLOG");
    await within(other).findByText(/stored: empty keeps it/);
    expect(within(other).getByLabelText(/API token/)).toHaveProperty("required", false);
    await user.type(within(other).getByLabelText(/Label that makes/), "agent");
    await user.type(within(other).getByLabelText(/Transition once nightmill starts/), "Doing");
    await user.click(within(other).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      tracker: "jira",
      trackerWith: {
        url: "https://acme.atlassian.net",
        project: "BLOG",
        email: "bot@acme.com",
        label: "agent",
        progressTransition: "Doing",
      },
    });
    // Or nightmill leaves the status in Jira alone.
    await user.click(within(other).getByRole("button", { name: "Change" }));
    await user.click(within(other).getByLabelText("Leave the status in Jira as it is"));
    expect(within(other).queryByLabelText(/Transition once nightmill starts/)).toBeNull();
    await user.click(within(other).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toMatchObject({
      trackerWith: { progressTransition: false, doneTransition: false },
    });

    // Removed: nightmill stops working on it, its history stays.
    answers["DELETE /setup/projects/shop"] = () => [
      409,
      { error: "nightmill is working on 1 ticket of shop" },
    ];
    let removed = false;
    answers["DELETE /setup/projects/blog"] = () => {
      removed = true;
      return [200, { restart: true }];
    };
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(shop).getByRole("button", { name: "Remove" }));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/tickets, runs and costs stay/);
    expect((await within(shop).findByRole("alert")).textContent).toContain("working on 1 ticket");
    await user.click(within(other).getByRole("button", { name: "Remove" }));
    expect(await within(other).findByText(/Removed.*restarts/)).toBeTruthy();
    expect(removed).toBe(true);
    // Its own flow, on the canvas, proposed as a whole.
    answers["GET /setup/projects/shop/flow"] = () => [
      200,
      { stages: { story: { agent: "developer" } }, edges: null, takes: null },
    ];
    const checkedFlows: unknown[] = [];
    answers["POST /setup/projects/shop/flow/check"] = ({ body }) => {
      checkedFlows.push(body);
      return [200, { problems: [], picture: null }];
    };
    const flowProposals: unknown[] = [];
    answers["POST /setup/projects/shop/factory"] = ({ body }) => {
      flowProposals.push(body);
      return [
        200,
        { pullRequest: "https://github.com/acme/shop/pull/9", changes: ["stage merge added"] },
      ];
    };
    await user.click(within(shop).getByRole("button", { name: "Change its flow…" }));
    const propose = await within(shop).findByRole("button", { name: "Propose as a pull request" });
    expect((propose as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(within(shop).getByLabelText("What it is"), "merge");
    await user.click(within(shop).getByRole("button", { name: "Add the stage" }));
    await waitFor(() =>
      expect(checkedFlows.at(-1)).toEqual({
        stages: { story: { agent: "developer" }, merge: { kind: "merge" } },
      }),
    );
    await user.click(propose);
    await waitFor(() =>
      expect(flowProposals).toEqual([
        { flow: { stages: { story: { agent: "developer" }, merge: { kind: "merge" } } } },
      ]),
    );
    expect(await within(shop).findByText("stage merge added")).toBeTruthy();
  });

  it("finds a project among many by its name, repository or member", async () => {
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    answers["GET /projects"] = () => [200, { projects: [] }];
    const names = ["Web shop", "Mobile app", "Payments API", "Search", "Billing", "Café portal"];
    answers["GET /setup/projects"] = () => [
      200,
      {
        projects: names.map((name, index) => ({
          slug: `p${index}`,
          name,
          repository: `github.com/acme/repo-${index}`,
          url: `https://github.com/acme/repo-${index}`,
          scm: "github",
          repositories: [],
          tracker: { plugin: "github", settings: false, issues: "github", with: null },
          factory: "factory.yaml",
          budget: null,
          roles: index === 4 ? { viewer: ["user:kim@acme.com"] } : {},
          pipeline: null,
          problem: null,
        })),
        changeable: true,
        source: "store",
      },
    ];
    open("/projects");
    const search = await screen.findByRole("searchbox", { name: "Search the projects" });
    const titles = () =>
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    await userEvent.type(search, "cafe");
    // Without its accent, and the count of what is left.
    await waitFor(() =>
      expect(titles().some((title) => title?.includes("Café portal"))).toBe(true),
    );
    expect(titles().some((title) => title?.includes("Web shop"))).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("1 of 6");
    await userEvent.clear(search);
    await userEvent.type(search, "kim@acme");
    await waitFor(() => expect(titles().some((title) => title?.includes("Billing"))).toBe(true));
    await userEvent.clear(search);
    await userEvent.type(search, "repo-2");
    await waitFor(() =>
      expect(titles().some((title) => title?.includes("Payments API"))).toBe(true),
    );
    await userEvent.type(search, "x");
    expect(await screen.findByText(/No project matches/)).toBeTruthy();
  });

  it("checks a project's readiness, and makes tickets of what is missing", async () => {
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    answers["GET /projects"] = () => [200, { projects: [] }];
    answers["GET /setup/projects"] = () => [
      200,
      {
        projects: [
          {
            slug: "shop",
            name: null,
            repository: "github.com/acme/shop",
            url: "https://github.com/acme/shop",
            scm: "github",
            repositories: [],
            tracker: { plugin: "github", settings: false, issues: "github", with: null },
            factory: "factory.yaml",
            budget: null,
            roles: {},
            pipeline: {
              stages: [],
              autoApprove: null,
              autoMerge: false,
              pullRequest: { failedChecks: false, comments: false },
              tasks: ["readiness"],
              readinessTask: true,
              limited: [],
            },
            problem: null,
          },
        ],
        changeable: true,
        source: "store",
      },
    ];
    answers["GET /projects/shop/readiness"] = () => [
      200,
      {
        readiness: {
          score: 60,
          level: "partly",
          findings: [
            {
              key: "tests",
              title: "It has tests",
              ok: true,
              weight: 25,
              detail: "12 test files",
              advice: null,
            },
            {
              key: "ci",
              title: "Changes are checked by CI",
              ok: false,
              weight: 15,
              detail: "no CI configuration found",
              advice: "Add a CI pipeline.",
            },
          ],
          commit: "abc",
          checkedAt: "2026-12-28T00:00:00.000Z",
        },
      },
    ];
    let made = false;
    answers["POST /projects/shop/readiness/tickets"] = () => {
      made = true;
      return [200, { tickets: [{ finding: "ci", ticket: "readiness-1", started: true }] }];
    };
    open("/projects");
    const user = userEvent.setup();
    const shop = await screen.findByRole("region", { name: "shop" });
    await user.click(within(shop).getByRole("button", { name: "Check readiness" }));
    await waitFor(() => expect(shop.textContent).toContain("Readiness · 60 of 100, partly ready"));
    expect(shop.textContent).toContain("yes It has tests: 12 test files");
    expect(shop.textContent).toContain(
      "not yet Changes are checked by CI: no CI configuration found",
    );
    expect(shop.textContent).toContain("Add a CI pipeline.");
    await user.click(within(shop).getByRole("button", { name: "Make tickets of what is missing" }));
    expect((await within(shop).findByRole("status")).textContent).toBe("readiness-1 started.");
    expect(made).toBe(true);
  });

  it("shows a project's tightened autonomy, and restores it", async () => {
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    let tightened = true;
    const autonomy = () => ({
      level: tightened ? "tightened" : "earned",
      since: tightened ? "2026-12-20T10:00:00.000Z" : null,
      reason: tightened
        ? "25% of the last 20 merged tickets failed after the merge (more than 20%)"
        : null,
      record: { merged: tightened ? 10 : 0, failures: 0, rework: 1, window: 20 },
      rules: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
      suggestion: tightened
        ? "Since it was tightened, 10 merged tickets went well: an administrator may restore its autonomy."
        : null,
    });
    answers["GET /projects"] = () => [
      200,
      {
        projects: [
          {
            slug: "shop",
            name: "shop",
            repositoryUrl: null,
            tickets: {},
            costMicroUsd: 0,
            budgets: [],
            removed: false,
            autonomy: autonomy(),
          },
        ],
      },
    ];
    answers["GET /setup/projects"] = () => [
      200,
      {
        projects: [
          {
            slug: "shop",
            name: null,
            repository: "github.com/acme/shop",
            url: "https://github.com/acme/shop",
            scm: "github",
            repositories: [],
            tracker: { plugin: "github", settings: false, issues: "github", with: null },
            factory: "factory.yaml",
            budget: null,
            roles: {},
            pipeline: null,
            problem: null,
          },
        ],
        changeable: true,
        source: "store",
      },
    ];
    answers["POST /projects/shop/autonomy/restore"] = () => {
      tightened = false;
      return [200, { autonomy: autonomy() }];
    };
    open("/projects");
    const user = userEvent.setup();
    const shop = await screen.findByRole("region", { name: "shop" });
    await waitFor(() => expect(shop.textContent).toContain("tightened"));
    expect(shop.textContent).toContain(
      "nightmill no longer merges by itself here, and approves less risk by itself, because 25% of the last 20 merged tickets failed after the merge (more than 20%).",
    );
    expect(shop.textContent).toContain(
      "10 merged since: 0% failed after the merge, 10% sent back. Tightened at more than 20% failed or more than 50% sent back.",
    );
    expect(shop.textContent).toContain("an administrator may restore its autonomy");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(shop).getByRole("button", { name: "Restore autonomy" }));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/tickets merged until now no longer count/);
    expect((await within(shop).findByRole("status")).textContent).toMatch(/Restored/);
    await waitFor(() => expect(shop.textContent).toContain("earned"));
    expect(shop.textContent).toContain("0 merged of the last 20: –");
    confirm.mockRestore();
  });

  it("changes the company's roles, but keeps those people have", async () => {
    answers["GET /users"] = () => [200, { users: [] }];
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    let sent: unknown;
    answers["PUT /roles"] = ({ body }) => {
      sent = body;
      return [200, { version: 3 }];
    };
    open("/people");
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: "Roles" });
    expect(
      within(section).getByText("decides requirements, verification gates; answers the agents"),
    ).toBeTruthy();
    await user.click(within(section).getByRole("button", { name: "Change roles" }));

    const developer = within(section).getByRole("group", { name: "developer" });
    const title = within(developer).getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "Engineer");
    await user.click(within(developer).getByLabelText("Architecture"));
    expect(
      (within(section).getByRole("button", { name: "Remove product-owner" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(within(section).getByRole("button", { name: "Remove stakeholder" }));
    await user.type(within(section).getByLabelText("New role's name"), "Not valid");
    await user.click(within(section).getByRole("button", { name: "Add role" }));
    expect(within(section).getByRole("alert").textContent).toMatch(/small letters/);
    await user.clear(within(section).getByLabelText("New role's name"));
    await user.type(within(section).getByLabelText("New role's name"), "qa");
    await user.type(within(section).getByLabelText("Its title"), "QA");
    await user.click(within(section).getByRole("button", { name: "Add role" }));
    await user.click(
      within(within(section).getByRole("group", { name: "qa" })).getByLabelText("Verification"),
    );
    await user.click(within(section).getByRole("button", { name: "Save roles" }));

    await waitFor(() => expect(sent).toBeDefined());
    expect(sent).toEqual({
      roles: {
        "product-owner": {
          title: "Product owner",
          access: "reviewer",
          gates: ["requirements", "verification"],
          answers: true,
        },
        developer: {
          title: "Engineer",
          access: "reviewer",
          gates: ["architecture", "code"],
          answers: true,
        },
        operations: { title: "Operations", access: "reviewer", gates: ["deploy"], answers: true },
        qa: { title: "QA", access: "reviewer", gates: ["verification"], answers: false },
      },
    });
    expect((await within(section).findByRole("status")).textContent).toMatch(/restarts/);
  });

  it("adds someone, hands over the password once, and changes roles", async () => {
    const people = [
      {
        email: "jo@example.com",
        name: "Jo",
        role: "admin",
        roles: ["admin"],
        login: "password",
        lastSeenAt: AT,
      },
      {
        email: "sso@example.com",
        name: "Sam",
        role: "reviewer",
        roles: ["product-owner", "operations"],
        login: "provider",
        lastSeenAt: null,
      },
    ];
    const sent: string[] = [];
    answers["GET /users"] = () => [200, { users: people }];
    answers["GET /roles"] = () => [200, ROLES_VIEW];
    answers["POST /users"] = ({ body }) => {
      sent.push(`add ${JSON.stringify(body)}`);
      people.push({
        email: "ada@example.com",
        name: "Ada",
        role: "viewer",
        roles: ["stakeholder"],
        login: "password",
        lastSeenAt: null,
      });
      return [201, { password: "picked-by-nightmill" }];
    };
    answers["PUT /users/ada%40example.com/role"] = ({ body }) => {
      sent.push(`role ${JSON.stringify(body)}`);
      return [204];
    };
    answers["DELETE /users/ada%40example.com"] = () => {
      sent.push("remove");
      return [204];
    };
    open("/");
    const user = userEvent.setup();
    const sidebar = await screen.findByRole("navigation", { name: "Main" });
    await user.click(within(sidebar).getByRole("link", { name: "People" }));
    await screen.findByText("sso@example.com");
    expect(screen.getByText("Product owner, Operations")).toBeTruthy();
    // Not oneself, and not who the identity provider decides about.
    expect(screen.queryByLabelText("Role of jo@example.com")).toBeNull();
    expect(screen.queryByLabelText("Role of sso@example.com")).toBeNull();
    expect(screen.queryAllByRole("button", { name: "New password" })).toHaveLength(0);

    await user.type(screen.getByLabelText("E-mail address"), "ada@example.com");
    await user.type(screen.getByLabelText("Name (optional)"), "Ada");
    // A developer, unless one chooses otherwise.
    expect((screen.getByLabelText("Role") as HTMLSelectElement).value).toBe("developer");
    await user.selectOptions(screen.getByLabelText("Role"), "Stakeholder");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("status")).textContent).toContain("picked-by-nightmill");
    expect(sent).toEqual(['add {"email":"ada@example.com","name":"Ada","role":"stakeholder"}']);

    await user.selectOptions(
      await screen.findByLabelText("Role of ada@example.com"),
      "Product owner",
    );
    await waitFor(() => expect(sent).toContain('role {"role":"product-owner"}'));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("picked-by-nightmill")).toBeNull();

    const row = screen.getByText("ada@example.com").closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Remove" }));
    expect(sent).not.toContain("remove");
    await user.click(within(row).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(sent).toContain("remove"));
  });

  it("makes API tokens, shows each once, and revokes them", async () => {
    const tokens: object[] = [];
    const sent: string[] = [];
    answers["GET /users"] = () => [200, { users: [] }];
    answers["GET /tokens"] = () => [200, { tokens }];
    answers["POST /tokens"] = ({ body }) => {
      sent.push(`make ${JSON.stringify(body)}`);
      const view = {
        id: "1",
        name: "ci",
        role: "reviewer",
        createdBy: "jo@example.com",
        createdAt: AT,
        expiresAt: "2027-03-19T00:00:00.000Z",
        lastUsedAt: null,
      };
      tokens.push(view);
      return [201, { ...view, token: "nmt_shown-once" }];
    };
    answers["DELETE /tokens/ci"] = () => {
      sent.push("revoke");
      tokens.pop();
      return [204];
    };
    open("/people");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "ci");
    // A token can be one that only reads the audit log.
    expect(
      within(screen.getByLabelText("Its role")).getByRole("option", {
        name: "Audit log only (for a SIEM)",
      }),
    ).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Its role"), "reviewer");
    await user.click(screen.getByRole("button", { name: "Make token" }));
    expect((await screen.findByRole("status")).textContent).toContain("nmt_shown-once");
    expect(sent).toEqual(['make {"name":"ci","role":"reviewer","days":90}']);
    const row = (await screen.findByText("by jo@example.com")).closest("tr") as HTMLElement;
    expect(row.textContent).toContain("2027-03-19");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("nmt_shown-once")).toBeNull();
    await user.click(within(row).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(sent).toContain("revoke"));
    await waitFor(() => expect(screen.queryByText("by jo@example.com")).toBeNull());
  });

  it("is only for administrators", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "reviewer" }];
    open("/people");
    expect(await screen.findByText(/Only an administrator can manage/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "People" })).toBeNull();
  });
});

describe("settings", () => {
  const view = {
    version: 2,
    locked: false,
    fromFile: false,
    ignored: [],
    sources: { login: "store", projects: "file", run: "default" },
    settings: {},
    stored: { login: { sessionHours: 8 } },
  };
  const versions = [
    {
      version: 2,
      author: "jo@example.com",
      comment: "shorter sessions",
      createdAt: AT,
      settings: { login: { sessionHours: 8 }, run: { timeoutMinutes: 5 } },
    },
    {
      version: 1,
      author: "jo@example.com",
      comment: "",
      createdAt: AT,
      settings: { login: { sessionHours: 12 }, run: { timeoutMinutes: 5 } },
    },
  ];

  it("shows where they come from and their history, and goes back to a version", async () => {
    answers["GET /settings"] = () => [200, view];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: unknown[] = [];
    answers["PUT /settings"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 3 }];
    };
    open("/");
    const user = userEvent.setup();
    const sidebar = await screen.findByRole("navigation", { name: "Main" });
    await user.click(within(sidebar).getByRole("link", { name: "Settings" }));
    expect(
      within(sidebar).getByRole("link", { name: "Settings" }).getAttribute("aria-current"),
    ).toBe("page");
    // Its section's pages, as tabs.
    const tabs = screen.getByRole("navigation", { name: "Settings" });
    expect(
      within(tabs)
        .getAllByRole("link")
        .map(({ textContent }) => textContent),
    ).toEqual(["General", "Secrets", "Setup checklist"]);
    expect((await screen.findByText("projects")).closest("tr")?.textContent).toBe(
      "projectsnightmill.yaml",
    );
    expect(await screen.findByText("Changed: login")).toBeTruthy();
    expect(screen.getByText("Changed: login, run")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Go back to this version…" }));
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await screen.findByText(/Stored as version 3/);
    expect(sent).toEqual([
      { base: 2, settings: versions[1]?.settings, comment: "Back to version 1" },
    ]);
  });

  it("downloads them as YAML, and stores an uploaded file as a new version", async () => {
    answers["GET /settings"] = () => [200, view];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: unknown[] = [];
    answers["PUT /settings"] = ({ body }) => {
      sent.push(body);
      return (body as { settings: { run?: unknown } }).settings.run === "nonsense"
        ? [400, { error: "run: expected an object" }]
        : [200, { version: 3 }];
    };
    const downloads: string[] = [];
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          void blob.text().then((text) => downloads.push(text));
          return "blob:settings";
        },
        revokeObjectURL: () => {},
      }),
    );
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    answers["GET /setup/updates"] = () => [
      200,
      {
        enabled: true,
        current: "0.4.0",
        latest: null,
        available: false,
        checkedAt: null,
        error: null,
        kubernetes: false,
      },
    ];
    open("/settings");
    const user = userEvent.setup();
    // Each setting leads to its documentation, of the version that runs.
    expect(
      (await screen.findByRole("link", { name: "reference of nightmill.yaml" })).getAttribute(
        "href",
      ),
    ).toBe("https://nightmill.io/docs/0.4/deployment.html#nightmillyaml");
    await user.click(await screen.findByRole("button", { name: "Download" }));
    await waitFor(() => expect(downloads).toEqual(["login:\n  sessionHours: 8\n"]));
    expect(names).toEqual(["nightmill-settings-2.yaml"]);

    const upload = (text: string) =>
      user.upload(
        screen.getByLabelText("Upload…"),
        new File([text], "s.yaml", { type: "application/yaml" }),
      );
    await upload("- a list");
    expect((await screen.findByRole("alert")).textContent).toContain("must be a mapping");
    await upload("run: nonsense");
    await user.click(await screen.findByRole("button", { name: "Store" }));
    expect((await screen.findByRole("alert")).textContent).toContain("run: expected an object");
    await upload("run:\n  timeoutMinutes: 9\n");
    await user.type(await screen.findByLabelText("Why (optional)"), "longer runs");
    await user.click(screen.getByRole("button", { name: "Store" }));
    await screen.findByText(/Stored as version 3/);
    expect(sent.at(-1)).toEqual({
      base: 2,
      settings: { run: { timeoutMinutes: 9 } },
      comment: "longer runs",
    });
  });

  it("lists where nightmill tells that tickets wait, and sends a test message", async () => {
    answers["GET /settings"] = () => [200, view];
    answers["GET /settings/versions"] = () => [200, { versions }];
    answers["GET /notifications"] = () => [
      200,
      {
        channels: [
          { name: "team", kind: "slack", projects: ["shop"], events: ["gate", "question"] },
        ],
      },
    ];
    answers["POST /notifications/team/test"] = () => [200, { sent: true }];
    open("/settings");
    const user = userEvent.setup();
    expect(
      (await screen.findByText(/Slack, for gates, questions of shop/)).textContent,
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send a test message" }));
    expect((await screen.findByText("Sent to team.")).textContent).toBeTruthy();

    // A new one: its address goes into the secrets first, then the settings.
    const calls: unknown[] = [];
    answers["PUT /secrets/notifications_ops"] = ({ body }) => {
      calls.push({ secret: body });
      return [204, null];
    };
    answers["PUT /settings"] = ({ body }) => {
      calls.push(body);
      return [200, { version: 3 }];
    };
    await user.click(screen.getByRole("button", { name: "Add a channel" }));
    await user.type(screen.getByLabelText("Name"), "ops");
    await user.selectOptions(screen.getByLabelText("Where"), "webhook");
    await user.type(screen.getByLabelText(/^Address/), "https://hooks.example.com/n");
    await user.click(screen.getByLabelText("questions"));
    await user.type(screen.getByLabelText(/Only these projects/), "shop, blog");
    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await screen.findByText(/ops is stored/);
    expect(calls).toEqual([
      { secret: { value: "https://hooks.example.com/n" } },
      {
        base: 2,
        settings: {
          login: { sessionHours: 8 },
          notifications: {
            ops: {
              kind: "webhook",
              projects: ["shop", "blog"],
              events: ["gate", "blocked", "budget", "autonomy"],
            },
          },
        },
        comment: "notifications: ops",
      },
    ]);
  });

  it("lists the secrets the configuration uses, and sets and removes them", async () => {
    let secrets = {
      available: true,
      vault: false,
      secrets: [
        { name: "gitlab_token", updatedAt: AT, updatedBy: "jo@example.com", file: false },
        { name: "old_token", updatedAt: AT, updatedBy: "jo@example.com", file: false },
      ],
      needed: [
        {
          name: "gitlab_token",
          for: "GitLab: the access token",
          optional: false,
          stored: true,
          file: false,
        },
        {
          name: "github_private_key",
          for: "GitHub: the app's private key",
          optional: false,
          stored: false,
          file: true,
        },
        {
          name: "notifications_team",
          for: "Notifications to team: the address",
          optional: false,
          stored: false,
          file: false,
        },
      ],
    };
    answers["GET /secrets"] = () => [200, secrets];
    const calls: string[] = [];
    answers["PUT /secrets/notifications_team"] = ({ body }) => {
      calls.push(`set ${(body as { value: string }).value}`);
      return [204, null];
    };
    answers["DELETE /secrets/old_token"] = () => {
      calls.push("remove old_token");
      secrets = { ...secrets, secrets: secrets.secrets.slice(0, 1) };
      return [204, null];
    };
    open("/secrets");
    const user = userEvent.setup();
    const team = await screen.findByRole("listitem", { name: "notifications_team" });
    expect(team.textContent).toContain("missing");
    const key = screen.getByRole("listitem", { name: "github_private_key" });
    expect(key.textContent).toContain("a file sets it");
    // A file wins: nothing to set here.
    expect(within(key).queryByRole("button")).toBeNull();
    expect(screen.getByRole("listitem", { name: "gitlab_token" }).textContent).toContain(
      "stored by jo@example.com",
    );
    await user.click(within(team).getByRole("button", { name: "Set" }));
    await user.type(
      within(team).getByLabelText("Value of notifications_team"),
      "https://hooks.slack.com/x",
    );
    await user.click(within(team).getByRole("button", { name: "Store" }));
    await screen.findByText(/notifications_team is stored/);
    // Values are never shown, not even the one just typed.
    expect(document.body.textContent).not.toContain("hooks.slack.com");

    vi.spyOn(window, "confirm").mockReturnValue(true);
    const old = screen.getByRole("listitem", { name: "old_token" });
    await user.click(within(old).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "old_token" })).toBeNull());
    expect(calls).toEqual(["set https://hooks.slack.com/x", "remove old_token"]);
  });

  it("sets the limits of runs, the rounds before a person steps in, and the update check", async () => {
    answers["GET /settings"] = () => [
      200,
      {
        ...view,
        sources: { ...view.sources, orchestrator: "file" },
        settings: { run: { isolation: "gvisor", cpus: 2 }, orchestrator: { maxAttempts: 5 } },
        stored: { login: { sessionHours: 8 }, run: { memoryMb: 8192 } },
      },
    ];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: unknown[] = [];
    answers["PUT /settings"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 3 }];
    };
    open("/settings");
    const user = userEvent.setup();
    const runs = await screen.findByRole("region", { name: "Runs and rounds" });
    expect(within(runs).getByLabelText("Memory per run, in MB")).toHaveProperty("value", "8192");
    // What nightmill.yaml sets is shown, not changed here.
    expect(within(runs).getByLabelText(/Runs per round/)).toHaveProperty("disabled", true);
    expect(within(runs).getByLabelText(/Runs per round/)).toHaveProperty("placeholder", "5");
    expect(runs.textContent).toContain("only nightmill.yaml sets it");
    await user.type(within(runs).getByLabelText("CPUs per run"), "4");
    await user.type(within(runs).getByLabelText(/Time limit of a run/), "90");
    await user.click(within(runs).getByLabelText(/Look for new releases/));
    await user.click(within(runs).getByRole("button", { name: "Store limits" }));
    await screen.findByText(/Stored as version 3/);
    expect(sent).toEqual([
      {
        base: 2,
        settings: {
          login: { sessionHours: 8 },
          run: { cpus: 4, memoryMb: 8192, timeoutSeconds: 5400 },
          updates: { check: false },
        },
        comment: "runs, rounds and updates",
      },
    ]);
    // More than three hours is not offered.
    expect(within(runs).getByLabelText(/Time limit of a run/)).toHaveProperty("max", "180");
  });

  it("keeps network profiles and approver groups, with the default profile", async () => {
    let settings: Record<string, unknown> = {
      networks: { npm: ["registry.npmjs.org"] },
      approvers: {},
    };
    let stored: Record<string, unknown> = { login: { sessionHours: 8 } };
    let version = 2;
    answers["GET /settings"] = () => [200, { ...view, version, settings, stored }];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: { settings: Record<string, unknown>; comment: string }[] = [];
    answers["PUT /settings"] = ({ body }) => {
      const change = body as { settings: Record<string, unknown>; comment: string };
      sent.push(change);
      stored = change.settings;
      settings = { ...settings, ...change.settings };
      version += 1;
      return [200, { version }];
    };
    open("/settings");
    const user = userEvent.setup();
    const networks = await screen.findByRole("region", { name: "Network profiles" });
    expect(networks.textContent).toContain("registry.npmjs.org");

    await user.click(within(networks).getByRole("button", { name: "Add a network profile" }));
    await user.type(within(networks).getByLabelText("Name"), "pypi");
    await user.type(
      within(networks).getByLabelText("Hosts, separated by commas"),
      "https://pypi.org",
    );
    await user.click(within(networks).getByRole("button", { name: "Save" }));
    expect((await within(networks).findByRole("alert")).textContent).toContain("without https://");
    await user.clear(within(networks).getByLabelText("Hosts, separated by commas"));
    await user.type(
      within(networks).getByLabelText("Hosts, separated by commas"),
      "pypi.org, files.pythonhosted.org",
    );
    await user.click(within(networks).getByRole("button", { name: "Save" }));
    expect(await within(networks).findByText("pypi.org, files.pythonhosted.org")).toBeTruthy();
    // The default profile is kept as it was, and the rest of what is stored too.
    expect(sent.at(-1)).toEqual({
      base: 2,
      settings: {
        login: { sessionHours: 8 },
        networks: {
          npm: ["registry.npmjs.org"],
          pypi: ["pypi.org", "files.pythonhosted.org"],
        },
      },
      comment: "networks: added pypi",
    });

    const approvers = screen.getByRole("region", { name: "Approver groups" });
    await user.click(within(approvers).getByRole("button", { name: "Add an approver group" }));
    await user.type(within(approvers).getByLabelText("As named in factory.yaml"), "ops");
    await user.type(
      within(approvers).getByLabelText(/E-mail addresses/),
      "ada@example.com grace@example.com",
    );
    await user.click(within(approvers).getByRole("button", { name: "Save" }));
    expect((await within(approvers).findByRole("alert")).textContent).toContain("role:");
    await user.clear(within(approvers).getByLabelText("As named in factory.yaml"));
    await user.type(within(approvers).getByLabelText("As named in factory.yaml"), "role:ops");
    await user.click(within(approvers).getByRole("button", { name: "Save" }));
    expect(await within(approvers).findByText("ada@example.com, grace@example.com")).toBeTruthy();
    expect(sent.at(-1)?.settings.approvers).toEqual({
      "role:ops": ["ada@example.com", "grace@example.com"],
    });

    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(networks).getByRole("button", { name: "Change pypi" }));
    await user.click(within(networks).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(networks.textContent).not.toContain("pythonhosted"));
    expect(sent.at(-1)?.comment).toBe("networks: removed pypi");
  });

  it("sets the company's risk settings, keeping what only YAML sets", async () => {
    let settings: Record<string, unknown> = {};
    let stored: Record<string, unknown> = { login: { sessionHours: 8 } };
    let version = 2;
    answers["GET /settings"] = () => [200, { ...view, version, settings, stored }];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: { settings: Record<string, unknown>; comment: string }[] = [];
    answers["PUT /settings"] = ({ body }) => {
      const change = body as { settings: Record<string, unknown>; comment: string };
      sent.push(change);
      stored = change.settings;
      settings = change.settings;
      version += 1;
      return [200, { version }];
    };
    open("/settings");
    const user = userEvent.setup();
    const risk = await screen.findByRole("region", { name: "Risk" });
    expect(within(risk).queryByLabelText("Critical paths")).toBeNull();
    await user.click(within(risk).getByLabelText(/Rate the changes of every project/));
    await user.selectOptions(within(risk).getByLabelText("nightmill approves by itself"), "low");
    await user.selectOptions(
      within(risk).getByLabelText("Merges by itself after the last gate"),
      "yes",
    );
    await user.type(within(risk).getByLabelText("Critical paths"), "src/payments/**\nsrc/auth/**");
    await user.type(within(risk).getByLabelText("Ticket labels"), "security high");
    await user.click(within(risk).getByRole("button", { name: "Store risk settings" }));
    expect((await within(risk).findByRole("alert")).textContent).toContain("medium or high");
    await user.clear(within(risk).getByLabelText("Ticket labels"));
    await user.type(within(risk).getByLabelText("Ticket labels"), "security: high");
    await user.click(within(risk).getByRole("button", { name: "Store risk settings" }));
    await screen.findByText(/Stored as version 3/);
    expect(sent.at(-1)).toEqual({
      base: 2,
      settings: {
        login: { sessionHours: 8 },
        risk: {
          autoApprove: "low",
          autoMerge: true,
          critical: ["src/payments/**", "src/auth/**"],
          labels: { security: "high" },
        },
      },
      comment: "risk: the company's settings",
    });
  });

  it("keeps the settings of a rating agent that only YAML has, and turns rating off", async () => {
    const agent = { agent: "reviewer", prompt: "Rate it." };
    const stored = { risk: { assess: agent, maxLines: 200 } };
    answers["GET /settings"] = () => [200, { ...view, settings: stored, stored }];
    answers["GET /settings/versions"] = () => [200, { versions }];
    const sent: { settings: Record<string, unknown> }[] = [];
    answers["PUT /settings"] = ({ body }) => {
      sent.push(body as { settings: Record<string, unknown> });
      return [200, { version: 3 }];
    };
    open("/settings");
    const user = userEvent.setup();
    const risk = await screen.findByRole("region", { name: "Risk" });
    expect(within(risk).getByLabelText("Who rates the changes")).toHaveProperty(
      "value",
      "settings",
    );
    await user.clear(within(risk).getByLabelText("Changed lines before medium risk"));
    await user.type(within(risk).getByLabelText("Changed lines before medium risk"), "400");
    await user.click(within(risk).getByRole("button", { name: "Store risk settings" }));
    await waitFor(() =>
      expect(sent.at(-1)?.settings).toEqual({ risk: { assess: agent, maxLines: 400 } }),
    );
    await user.click(within(risk).getByLabelText(/Rate the changes of every project/));
    await user.click(within(risk).getByRole("button", { name: "Store risk settings" }));
    await waitFor(() => expect(sent.at(-1)?.settings).toEqual({}));
  });

  it("changes nothing that nightmill.yaml locks", async () => {
    answers["GET /settings"] = () => [200, { ...view, locked: true }];
    answers["GET /settings/versions"] = () => [200, { versions }];
    open("/settings");
    await screen.findByText(/locks the settings/);
    expect(screen.queryByLabelText("Upload…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Go back to this version…" })).toBeNull();
  });

  it("stops all runs in an emergency, shows it on every page, and resumes", async () => {
    answers["GET /settings"] = () => [200, view];
    answers["GET /settings/versions"] = () => [200, { versions }];
    let stops: unknown[] = [];
    const sent: unknown[] = [];
    answers["GET /stops"] = () => [200, { stops }];
    answers["PUT /stops"] = ({ body }) => {
      sent.push(body);
      stops = [
        {
          scope: "instance",
          name: "",
          reason: "An agent leaks secrets",
          by: "jo@example.com",
          at: "2026-12-24T22:00:00.000Z",
        },
      ];
      return [200, { stopped: 3 }];
    };
    answers["DELETE /stops"] = () => {
      stops = [];
      return [200, { resumed: true }];
    };
    open("/settings");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Why"), "An agent leaks secrets");
    await user.click(screen.getByRole("button", { name: "Stop runs" }));
    expect((await screen.findByText(/Stopped: 3 running runs stopped/)).textContent).toBeTruthy();
    expect(sent).toEqual([{ scope: "instance", reason: "An agent leaks secrets" }]);
    const banner = await screen.findByText("All runs are stopped");
    expect(banner.closest("[role=alert]")?.textContent).toContain(
      "An agent leaks secrets (jo@example.com)",
    );
    await user.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(screen.queryByText("All runs are stopped")).toBeNull());
  });
});

describe("audit log", () => {
  it("says who changed what, and pages back", async () => {
    const event = (id: number, action: string, subject: string | null, details = {}) => ({
      id,
      actor: id === 1 ? "the command line" : "jo@example.com",
      action,
      subject,
      details,
      at: AT,
    });
    const asked: string[] = [];
    answers["GET /audit"] = ({ url }) => {
      asked.push(url.search);
      return url.searchParams.get("before") === null
        ? [
            200,
            {
              events: [
                event(5, "settings.stored", "version 3", { comment: "more room" }),
                event(4, "user.role_changed", "sam@example.com", {
                  role: "admin",
                  before: "viewer",
                }),
                event(3, "secret.set", "oidc_client_secret"),
              ],
              more: true,
            },
          ]
        : [
            200,
            { events: [event(1, "user.added", "jo@example.com", { role: "admin" })], more: false },
          ];
    };
    open("/");
    const user = userEvent.setup();
    const sidebar = await screen.findByRole("navigation", { name: "Main" });
    await user.click(within(sidebar).getByRole("link", { name: "Audit log" }));
    const rows = async () =>
      (await screen.findAllByRole("row")).map(
        (row) => (row as HTMLTableRowElement).cells[1]?.textContent,
      );
    expect(await rows()).toEqual([
      "jo@example.com stored the settings as version 3: more room",
      "jo@example.com made sam@example.com an administrator, before a viewer",
      "jo@example.com set the secret oidc_client_secret",
    ]);
    await user.click(screen.getByRole("button", { name: "Show older" }));
    await waitFor(async () => expect(await rows()).toHaveLength(4));
    expect((await rows()).at(-1)).toBe("the command line added jo@example.com as an administrator");
    expect(asked).toEqual(["", "?before=3"]);
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();

    answers["GET /audit/verify"] = () => [
      200,
      {
        ok: false,
        entries: 3,
        head: { seq: 3, hash: "ab".repeat(32), at: AT },
        broken: { seq: 4, reason: "entry 4 is missing" },
      },
    ];
    await user.click(screen.getByRole("button", { name: "Check that nothing was changed" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "The log is broken at entry 4: entry 4 is missing.",
    );
  });

  it("says where the audit log is sent on, and how far it got", async () => {
    answers["GET /audit"] = () => [200, { events: [], more: false }];
    answers["GET /audit/forwarding"] = () => [
      200,
      {
        targets: [
          { name: "siem", kind: "https", seq: 9, behind: 0, sentAt: AT, error: null },
          {
            name: "otel",
            kind: "otlp",
            seq: 2,
            behind: 7,
            sentAt: null,
            error: "collector answered 503",
          },
        ],
      },
    ];
    open("/audit");
    const sent = await screen.findByRole("region", { name: "Sent on" });
    expect(within(sent).getByText(/up to date/)).toBeTruthy();
    expect(within(sent).getByText("7 entries to go")).toBeTruthy();
    expect(within(sent).getByRole("alert").textContent).toBe("Failing: collector answered 503");
  });

  it("warns of models without a price, and keeps the administrators' prices", async () => {
    const opus = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 8 };
    let set: Record<string, unknown> = {};
    const used = () => [
      {
        model: "anthropic/claude-opus-5-5",
        projects: ["shop"],
        runs: 12,
        price: opus,
        source: "list",
        from: "Anthropic's pricing page",
      },
      Object.hasOwn(set, "ollama/qwen3")
        ? {
            model: "ollama/qwen3",
            projects: ["shop"],
            runs: 3,
            price: set["ollama/qwen3"],
            source: "set",
            from: "ollama/qwen3",
          }
        : {
            model: "ollama/qwen3",
            projects: ["shop"],
            runs: 3,
            price: { input: 10, output: 50, cacheRead: 1 },
            source: "default",
            from: "nightmill's default",
          },
    ];
    answers["GET /prices"] = () => [
      200,
      {
        set,
        list: [{ model: "claude-opus-5-5", ...opus, source: "Anthropic's pricing page" }],
        default: { input: 10, output: 50, cacheRead: 1, source: "nightmill's default" },
        used: used(),
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /prices"] = ({ body }) => {
      sent.push(body);
      const { model, price } = body as { model: string; price: unknown };
      set = { ...set, [model]: price };
      return [200, { version: 4 }];
    };
    open("/prices");
    const user = userEvent.setup();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "ollama/qwen3 count at the default of $10 in and $50 out",
    );
    await user.click(screen.getByRole("button", { name: "Set the price of ollama/qwen3" }));
    const form = screen.getByRole("button", { name: "Save the price" }).closest("form");
    if (form === null) throw new Error("no form");
    await user.clear(within(form).getByLabelText("Input"));
    await user.type(within(form).getByLabelText("Input"), "0");
    await user.clear(within(form).getByLabelText(/^Output/));
    await user.type(within(form).getByLabelText(/^Output/), "x");
    await user.click(within(form).getByRole("button", { name: "Save the price" }));
    expect(within(form).getByRole("alert").textContent).toContain("Output");
    await user.clear(within(form).getByLabelText(/^Output/));
    await user.type(within(form).getByLabelText(/^Output/), "0");
    await user.clear(within(form).getByLabelText(/^Cache read/));
    await user.click(within(form).getByRole("button", { name: "Save the price" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({
        model: "ollama/qwen3",
        price: { input: 0, output: 0 },
      }),
    );
    expect((await screen.findByRole("status")).textContent).toContain("version 4");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

    // A price for all of a provider's models.
    await user.click(screen.getByRole("button", { name: "Add a price…" }));
    await user.type(screen.getByLabelText("Model"), "openai/*");
    await user.type(screen.getByLabelText("Input"), "1");
    await user.type(screen.getByLabelText(/^Output/), "8");
    await user.click(screen.getByRole("button", { name: "Save the price" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({ model: "openai/*", price: { input: 1, output: 8 } }),
    );
  });

  it("sets the models of all projects, suggested from the providers, and of one project", async () => {
    let models = { aliases: {}, allowed: [] as string[] };
    let projectModels: Record<string, unknown> = {};
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        minimum: {
          gate: "auto",
          autoApprove: "medium",
          autoMerge: true,
          stages: [],
          suites: {},
          fixedAgents: false,
        },
        models,
        limited: [],
        builtinStages: [],
        groups: [],
        projects: ["shop"],
        projectModels,
        projectRuns: {},
        changeable: true,
      },
    ];
    answers["GET /setup/model"] = () => [
      200,
      {
        credentials: {
          anthropic: { name: "anthropic_api_key", source: "file" },
          openai: { name: "openai_api_key", source: "sealed", seal: "x" },
        },
        managed: { openai: { kind: "openai" } },
      },
    ];
    answers["GET /setup/model/providers/openai/models"] = () => [
      200,
      { models: ["gpt-5.6", "gpt-5.6-luna"] },
    ];
    answers["GET /setup/model/providers/anthropic/models"] = () => [
      404,
      { error: "does not list" },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/models"] = ({ body }) => {
      sent.push(body);
      models = body as typeof models;
      return [200, { version: 2 }];
    };
    answers["PUT /projects/shop/models"] = ({ body }) => {
      sent.push(body);
      projectModels = { shop: body };
      return [200, { version: 3 }];
    };
    open("/models");
    const user = userEvent.setup();
    // Each provider set up, with its models to tick: those OpenAI lists, Claude's by name.
    const openai = await screen.findByRole("group", { name: /^openai/ });
    await within(openai).findByRole("checkbox", { name: "Allow openai/gpt-5.6" });
    const anthropic = screen.getByRole("group", { name: /^anthropic/ });
    expect(within(anthropic).getByText("no limit yet")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: /Use Claude's/ }));
    await user.click(
      within(anthropic).getByRole("checkbox", { name: "Allow anthropic/claude-opus-5-5" }),
    );
    // The fast model is not allowed yet: saving says so.
    await user.click(screen.getByRole("button", { name: "Save the models" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "fast: anthropic/claude-haiku-5-5 is not among the allowed models; tick it first",
    );
    await user.click(
      within(anthropic).getByRole("checkbox", { name: "Allow anthropic/claude-haiku-5-5" }),
    );
    await user.click(within(openai).getByLabelText(/Every model of openai/));
    expect(within(openai).queryByRole("checkbox", { name: "Allow openai/gpt-5.6" })).toBeNull();
    // A model it does not list, by name.
    await user.type(within(anthropic).getByLabelText("Another model of anthropic"), "claude-x-1");
    await user.click(within(anthropic).getByRole("button", { name: "Add" }));
    expect(
      within(anthropic).getByRole("checkbox", { name: "Allow anthropic/claude-x-1" }),
    ).toHaveProperty("checked", true);
    expect(within(anthropic).getByText("3 allowed")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save the models" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({
        aliases: { default: "anthropic/claude-opus-5-5", fast: "anthropic/claude-haiku-5-5" },
        allowed: [
          "anthropic/claude-opus-5-5",
          "anthropic/claude-haiku-5-5",
          "openai/*",
          "anthropic/claude-x-1",
        ],
      }),
    );

    // Models to go on with when a provider fails.
    const fallbacks = screen.getByLabelText("Fallback models");
    await user.type(fallbacks, "anthropic/claude-opus-5-5");
    await user.click(screen.getByRole("button", { name: "Save the fallbacks" }));
    expect(screen.getByRole("alert").textContent).toMatch(/^line 1: write it as/);
    await user.type(fallbacks, ": bedrock/claude-opus-5-5, vertex/claude-opus-5-5");
    await user.click(screen.getByRole("button", { name: "Save the fallbacks" }));
    await waitFor(() =>
      expect(sent.at(-1)).toMatchObject({
        fallbacks: {
          "anthropic/claude-opus-5-5": ["bedrock/claude-opus-5-5", "vertex/claude-opus-5-5"],
        },
      }),
    );

    // One project with OpenAI's model, chosen among those allowed for all.
    await user.selectOptions(screen.getByLabelText("Project"), "shop");
    const own = screen.getByRole("button", { name: "Save the models of shop" }).closest("form");
    if (own === null) throw new Error("no form");
    const choices = [...within(own).getByLabelText("Model for default").querySelectorAll("option")];
    expect(choices.map((option) => option.value)).toEqual([
      "",
      "anthropic/claude-opus-5-5",
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-x-1",
      "openai/gpt-5.6",
      "openai/gpt-5.6-luna",
    ]);
    expect(choices[0]?.textContent).toBe("as for all projects: anthropic/claude-opus-5-5");
    await user.selectOptions(within(own).getByLabelText("Model for default"), "openai/gpt-5.6");
    await user.click(within(own).getByRole("checkbox", { name: "Allow openai/gpt-5.6" }));
    await user.click(within(own).getByRole("button", { name: "Save the models of shop" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({
        aliases: { default: "openai/gpt-5.6" },
        allowed: ["openai/gpt-5.6"],
      }),
    );
  });

  it("keeps a library of stages that projects use as org://<name>", async () => {
    let stages: {
      name: string;
      stage: Record<string, unknown>;
      version: number;
      earlier: unknown[];
    }[] = [];
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        stages,
        minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        groups: [],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/stages/pci-review"] = ({ body }) => {
      sent.push(body);
      stages = [
        {
          name: "pci-review",
          stage: body as Record<string, unknown>,
          version: 2,
          earlier: [
            {
              version: 1,
              stage: { kind: "review" },
              replacedBy: "ada@example.com",
              replacedAt: "2027-01-02T10:00:00.000Z",
            },
          ],
        },
      ];
      return [200, { version: 2 }];
    };
    answers["DELETE /policies/stages/pci-review"] = () => {
      stages = [];
      return [200, { version: 3 }];
    };
    open("/library?part=guardrails");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a stage" }));
    await user.type(screen.getByLabelText(/^Name, as projects use it/), "pci-review");
    const yaml = screen.getByLabelText(/^The stage, as in/);
    await user.type(yaml, "kind: [[review");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toMatch(/^That is no YAML/);
    // An external stage can be tried before it is saved.
    const tried: unknown[] = [];
    answers["POST /policies/stages/test"] = ({ body }) => {
      tried.push(body);
      return [200, { ok: false, said: "changes.example.com answered 401" }];
    };
    expect(screen.queryByRole("button", { name: "Send a test call" })).toBeNull();
    await user.clear(yaml);
    await user.type(
      yaml,
      "kind: external{enter}url: https://changes.example.com/n{enter}secret: board",
    );
    await user.click(screen.getByRole("button", { name: "Send a test call" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "The test call failed: changes.example.com answered 401",
    );
    expect(tried).toEqual([
      {
        name: "pci-review",
        stage: { kind: "external", url: "https://changes.example.com/n", secret: "board" },
      },
    ]);
    await user.clear(yaml);
    await user.type(yaml, "kind: review{enter}prompt: repo://pci.md");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toEqual([{ kind: "review", prompt: "repo://pci.md" }]));
    const card = (await screen.findByRole("heading", { name: "pci-review" })).closest("div");
    if (card === null) throw new Error("no card");
    expect(within(card).getByText("uses: org://pci-review")).toBeTruthy();
    // Its versions: the one now, and the one a project can still pin.
    expect(within(card).getByText("version 2")).toBeTruthy();
    expect(screen.getByText(/^Earlier versions \(1\)/)).toBeTruthy();
    expect(screen.getByText(/by ada@example.com/)).toBeTruthy();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(card).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText(/^No stages yet/)).toBeTruthy();
  });

  it("takes stage packs from git, at a tag, after showing what changes", async () => {
    const pack = {
      name: "acme",
      repository: "github.com/acme/stages",
      ref: "v1",
      scm: null,
      commit: "a".repeat(40),
      stages: ["pci-review"],
      flows: [],
      problem: null,
    };
    let packs: (typeof pack)[] = [];
    let checkRegistries: string[] = [];
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        stages:
          packs.length === 0
            ? []
            : [
                {
                  name: "acme/pci-review",
                  stage: { kind: "review" },
                  pack: "acme",
                  version: 1,
                  earlier: [],
                },
              ],
        packs,
        checkRegistries,
        minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        groups: [],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/packs/acme"] = ({ body }) => {
      sent.push(body);
      const { ref } = body as { ref: string };
      if (ref === "v0") return [400, { error: "cannot read the stage pack: no tag v0" }];
      packs = [{ ...pack, ref }];
      return [200, { version: 1 }];
    };
    answers["GET /policies/packs/acme/tags"] = () => [
      200,
      {
        tags: [
          { name: "v2", commit: "b".repeat(40) },
          { name: "v1", commit: pack.commit },
        ],
      },
    ];
    answers["POST /policies/packs/acme/preview"] = () => [
      200,
      {
        commit: "b".repeat(40),
        changes: [
          {
            kind: "stage",
            name: "docs",
            change: "added",
            before: null,
            after: { kind: "notify", to: ["team"] },
          },
        ],
      },
    ];
    open("/library?part=guardrails");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a stage pack" }));
    await user.type(screen.getByLabelText(/^Name, as projects use it: org:\/\/<name>/), "acme");
    await user.type(screen.getByLabelText("Repository"), "github.com/acme/stages");
    await user.type(screen.getByLabelText("Tag or commit"), "v0");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "cannot read the stage pack: no tag v0",
    );
    await user.clear(screen.getByLabelText("Tag or commit"));
    await user.type(screen.getByLabelText("Tag or commit"), "v1");
    await user.click(screen.getByRole("button", { name: "Add" }));
    const card = (await screen.findByRole("heading", { name: "acme" })).closest(
      "div",
    )?.parentElement;
    if (!card) throw new Error("no card");
    expect(within(card).getByText("Stages: acme/pci-review")).toBeTruthy();
    // Its stages are in the library, and change in the pack, not here.
    const stage = (await screen.findByRole("heading", { name: "acme/pci-review" })).closest("div");
    if (stage === null) throw new Error("no stage card");
    expect(within(stage).getByText("from the pack acme")).toBeTruthy();
    expect(within(stage).queryByRole("button", { name: "Change…" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Check for updates" }));
    await user.selectOptions(await within(card).findByLabelText("Take it at"), "v2");
    expect(await within(card).findByText("stage acme/docs: added")).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Take acme at v2" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({ repository: "github.com/acme/stages", ref: "v2" }),
    );
    // Where group maintainers' checks may take their images from.
    answers["PUT /policies/check-registries"] = ({ body }) => {
      checkRegistries = (body as { registries: string[] }).registries;
      return [200, { version: 2 }];
    };
    const section = screen.getByRole("region", { name: "Registries for checks" });
    expect(within(section).getByText("None: only administrators add checks.")).toBeTruthy();
    await user.click(within(section).getByRole("button", { name: "Change…" }));
    await user.type(
      within(section).getByLabelText(/^Registries or paths/),
      "ghcr.io/acme/ quay.io/x",
    );
    await user.click(within(section).getByRole("button", { name: "Save" }));
    expect(await within(section).findByText("ghcr.io/acme/")).toBeTruthy();
    expect(checkRegistries).toEqual(["ghcr.io/acme/", "quay.io/x"]);
  });

  it("keeps flows as drafts until they are published as versions", async () => {
    type Flow = {
      name: string;
      title: string | null;
      description: string | null;
      versions: { version: number; stages: object; edges: unknown[] | null }[];
      draft: { stages: object; edges: unknown[] | null } | null;
    };
    let flows: Flow[] = [];
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        stages: [],
        flows,
        minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        builtinFlows: [
          {
            name: "quick",
            title: "Straight to code",
            description: "An agent does the work.",
            version: 1,
            stages: { implementation: { agent: "$agent", gate: "review" } },
            edges: null,
            picture: {
              nodes: [
                { id: "@start", type: "start" },
                {
                  id: "implementation",
                  type: "stage",
                  stage: { name: "implementation", kind: "agent", detail: "developer" },
                },
                { id: "@end", type: "end" },
              ],
              edges: [
                { from: "@start", to: "implementation", on: "passed" },
                { from: "implementation", to: "@end", on: "passed" },
              ],
            },
          },
        ],
        groups: [],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/flows/bugfix"] = ({ body }) => {
      sent.push(body);
      const { stages, edges } = body as { stages: object; edges?: unknown[] };
      flows = [
        {
          name: "bugfix",
          title: "Bug fixes",
          description: null,
          versions: flows[0]?.versions ?? [],
          draft: { stages, edges: edges ?? null },
        },
      ];
      return [200, { version: 2 }];
    };
    answers["POST /policies/flows/bugfix/publish"] = () => {
      const flow = flows[0] as Flow;
      flows = [
        {
          ...flow,
          versions: [{ version: 1, ...(flow.draft as NonNullable<Flow["draft"]>) }],
          draft: null,
        },
      ];
      return [200, { version: 3 }];
    };
    open("/library?part=guardrails");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a flow" }));
    await user.type(screen.getByLabelText(/^Name, as projects name it/), "bugfix");
    await user.type(screen.getByLabelText("Title"), "Bug fixes");
    const yaml = screen.getByLabelText(/stages and edges, as in/);
    await user.type(yaml, "steps: 1");
    await user.click(screen.getByRole("button", { name: "Save the draft" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "A flow has only stages and edges, not steps.",
    );
    await user.clear(yaml);
    await user.type(yaml, "stages:{enter}  fix: {{ agent: developer }");
    await user.click(screen.getByRole("button", { name: "Save the draft" }));
    await waitFor(() =>
      expect(sent).toEqual([
        { title: "Bug fixes", description: null, stages: { fix: { agent: "developer" } } },
      ]),
    );
    const card = (await screen.findByRole("heading", { name: "Bug fixes" })).closest("div");
    if (card === null) throw new Error("no card");
    expect(within(card).getByText("not published")).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Publish version 1" }));
    await waitFor(() => expect(within(card).queryByText("not published")).toBeNull());
    expect(within(card).getByText("version 1")).toBeTruthy();
    expect(within(card).queryByText("draft")).toBeNull();
    // A version shows as a picture of how it runs for projects, with what is wrong with it.
    const checked: unknown[] = [];
    answers["POST /policies/flows/check"] = ({ body }) => {
      checked.push(body);
      return [
        200,
        {
          problems: [{ path: "stages.fix.agent", message: "is no agent of this instance" }],
          picture: {
            nodes: [
              { id: "@start", type: "start" },
              {
                id: "fix",
                type: "stage",
                stage: { name: "fix", kind: "agent", detail: "developer" },
              },
              { id: "@end", type: "end" },
            ],
            edges: [
              { from: "@start", to: "fix", on: "passed" },
              { from: "fix", to: "@end", on: "passed" },
            ],
          },
        },
      ];
    };
    await user.click(screen.getByRole("button", { name: "@1" }));
    expect(await screen.findByRole("img", { name: "The flow: fix." })).toBeTruthy();
    expect(checked).toEqual([{ stages: { fix: { agent: "developer" } } }]);
    expect(screen.getByText(/is no agent of this instance/)).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: "YAML" })[0] as HTMLElement);
    expect(await screen.findByText(/fix:/)).toBeTruthy();
    await user.click(screen.getByText(/^nightmill's flows/));
    expect(screen.getByText("nightmill://quick")).toBeTruthy();
    expect(await screen.findByRole("img", { name: "The flow: implementation." })).toBeTruthy();
  });

  it("builds a flow in the editor's panel, with the YAML view and the checks following", async () => {
    const part = {
      principles: [],
      skills: [],
      mcp: [],
      registries: [],
      stages: [
        { name: "pci", stage: { agent: "reviewer", verifies: true }, version: 1, earlier: [] },
      ],
      flows: [],
      flowPolicy: null,
      minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [], library: [] },
      models: { aliases: {}, allowed: [] },
      runs: {},
      costs: {},
      autonomy: {},
    };
    answers["GET /policies"] = () => [
      200,
      {
        ...part,
        budget: null,
        limited: [],
        builtinStages: [{ name: "security", title: "Security review", description: "" }],
        builtinFlows: [],
        groups: [],
        maintains: [],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const checked: { stages: object; edges?: unknown[] }[] = [];
    answers["POST /policies/flows/check"] = ({ body }) => {
      checked.push(body as { stages: object });
      const stages = Object.keys((body as { stages: object }).stages);
      return [
        200,
        {
          problems: stages.includes("merge")
            ? []
            : [{ path: "stages.build", message: "nothing merges its work" }],
          picture: null,
        },
      ];
    };
    const sent: unknown[] = [];
    answers["PUT /policies/flows/standard"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 2 }];
    };
    open("/library?part=guardrails");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a flow" }));
    await user.type(screen.getByLabelText(/^Name, as projects name it/), "standard");
    // An agent stage, then one of the library, then a merge: each comes last.
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    expect(await screen.findByRole("group", { name: "The stage build" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText(/nothing merges its work/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("What it is"), "org://pci");
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await user.selectOptions(screen.getByLabelText("What it is"), "merge");
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    // Failed work from the check goes back to the agent: the edges are written out.
    await user.click(screen.getByRole("button", { name: "Done" }));
    const yaml = screen.getByLabelText(/stages and edges, as in/) as HTMLTextAreaElement;
    expect(yaml.value).toBe(
      "stages:\n  build:\n    agent: developer\n  pci:\n    uses: org://pci\n  merge:\n    kind: merge\n",
    );
    expect(await screen.findByText("Projects can take it as it is.")).toBeTruthy();
    expect(checked.at(-1)).toEqual({
      stages: {
        build: { agent: "developer" },
        pci: { uses: "org://pci" },
        merge: { kind: "merge" },
      },
    });
    // Choosing a stage without the canvas: through the YAML view, then its panel.
    await user.clear(yaml);
    await user.type(
      yaml,
      "stages:{enter}  build: {{ agent: developer }{enter}  pci: {{ uses: org://pci }{enter}  merge: {{ kind: merge }",
    );
    yaml.blur();
    expect(screen.queryByText(/That is no YAML yet/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save the draft" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      title: null,
      description: null,
      stages: {
        build: { agent: "developer" },
        pci: { uses: "org://pci" },
        merge: { kind: "merge" },
      },
    });
  });

  it("compares two versions of a flow, or a version and the draft", async () => {
    const { FlowCompare } = await import("./components/flow/compare.js");
    const stages = { build: { agent: "developer" }, merge: { kind: "merge" } };
    render(
      <FlowCompare
        flow={{
          name: "standard",
          pack: null,
          title: null,
          description: null,
          versions: [
            { version: 1, stages, edges: null, author: null, at: null },
            {
              version: 2,
              stages: { ...stages, tests: { suites: ["unit"] } },
              edges: null,
              author: null,
              at: null,
            },
          ],
          draft: {
            stages,
            edges: ["start -> build", "build -> merge", "merge -> end"],
            author: null,
            at: null,
          },
        }}
      />,
    );
    const user = userEvent.setup();
    // The two latest: version 2 and the draft.
    expect(screen.getByText(/^Stages removed/).textContent).toBe("Stages removed: tests");
    await user.selectOptions(screen.getByLabelText("From"), "1");
    await user.selectOptions(screen.getByLabelText("to"), "2");
    expect(screen.getByText(/^Stages added/).textContent).toBe("Stages added: tests");
    expect(screen.getByText(/^Ways added/).textContent).toBe(
      "Ways added: merge on to tests; tests on to end",
    );
    expect(screen.getByText("+ tests:")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("to"), "1");
    expect(screen.getByText("Nothing changed.")).toBeTruthy();
  });

  it("adds a check by its image, where the flow may have checks of its own", async () => {
    const { FlowEditor } = await import("./components/flow/editor.js");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    let draft: { stages: Record<string, Record<string, unknown>>; edges?: unknown[] } = {
      stages: { build: { agent: "developer" } },
    };
    const client = new QueryClient();
    const view = (checks: boolean) => (
      <QueryClientProvider client={client}>
        <FlowEditor
          value={draft}
          onChange={(next) => {
            draft = next;
            rendered.rerender(view(checks));
          }}
          check={async () => ({ problems: [], picture: null })}
          scope="test"
          library={[]}
          builtin={[
            { name: "security-review", title: "Security review", kind: "review" },
            { name: "secret-scan", title: "Secret scan", kind: "check" },
          ]}
          checks={checks}
          onYamlProblem={() => {}}
        />
      </QueryClientProvider>
    );
    const rendered = render(view(true));
    const user = userEvent.setup();
    const kind = await screen.findByLabelText("What it is");
    await user.selectOptions(kind, "check");
    const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add the stage" });
    expect(add.disabled).toBe(true);
    const image = `ghcr.io/acme/scanner@sha256:${"a".repeat(64)}`;
    await user.type(screen.getByLabelText("Image, pinned by its digest"), image);
    await user.click(add);
    expect(draft.stages.check).toEqual({ kind: "check", image });
    // Another system, by its address and the secret that signs.
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await user.selectOptions(await screen.findByLabelText("What it is"), "external");
    await user.type(screen.getByLabelText("Address it calls"), "https://changes.example.com/n");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add the stage" }).disabled).toBe(
      true,
    );
    await user.type(screen.getByLabelText("Secret that signs, stages_…"), "board");
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    expect(draft.stages.external).toEqual({
      kind: "external",
      url: "https://changes.example.com/n",
      secret: "board",
    });
    // Or Jira, by its site, project and statuses.
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await user.selectOptions(await screen.findByLabelText("What it is"), "external");
    await user.selectOptions(screen.getByLabelText("What it asks"), "jira");
    await user.type(screen.getByLabelText("Jira site"), "https://acme.atlassian.net");
    await user.type(screen.getByLabelText("Project key"), "cab");
    await user.type(
      screen.getByLabelText("Account's e-mail address (Jira Cloud)"),
      "bot@acme.example",
    );
    await user.type(screen.getByLabelText("Secret to sign in with, stages_…"), "jira");
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    expect(draft.stages["external-2"]).toEqual({
      kind: "external",
      secret: "jira",
      jira: {
        url: "https://acme.atlassian.net",
        email: "bot@acme.example",
        project: "CAB",
        approved: ["Approved"],
        rejected: ["Declined"],
      },
    });
    // An approval of four eyes: two people, neither of whom changed it by hand.
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await user.selectOptions(await screen.findByLabelText("What it is"), "approval");
    await user.selectOptions(screen.getByLabelText(/^How many people approve/), "2");
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    expect(draft.stages.approval).toEqual({ kind: "approval", approvals: 2 });
    // A project's own flow only uses the library's checks.
    rendered.rerender(view(false));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    const options = within(await screen.findByLabelText("What it is")).getAllByRole("option");
    expect(options.map((option) => option.getAttribute("value"))).not.toContain("check");
    // Another system only as the project's own CI/CD: the others send its data out.
    await user.selectOptions(screen.getByLabelText("What it is"), "external");
    expect(
      within(screen.getByLabelText("What it asks"))
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["pipeline"]);
    // nightmill's own: its image, so no agent.
    await user.selectOptions(screen.getByLabelText("What it is"), "nightmill-check:secret-scan");
    expect(screen.queryByLabelText("Agent")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add the stage" }));
    expect(draft.stages["secret-scan"]).toEqual({ uses: "secret-scan" });
  });

  it("connects stages and sets conditions in the panel of a stage and of a way", async () => {
    const { FlowEditor } = await import("./components/flow/editor.js");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    let draft: { stages: Record<string, Record<string, unknown>>; edges?: unknown[] } = {
      stages: {
        build: { agent: "developer" },
        tests: { suites: ["unit"] },
        merge: { kind: "merge" },
      },
    };
    const client = new QueryClient();
    const view = () => (
      <QueryClientProvider client={client}>
        <FlowEditor
          value={draft}
          onChange={(next) => {
            draft = next;
            rendered.rerender(view());
          }}
          check={async () => ({ problems: [], picture: null })}
          scope="test"
          library={[]}
          builtin={[]}
          onYamlProblem={() => {}}
        />
      </QueryClientProvider>
    );
    const rendered = render(view());
    const user = userEvent.setup();
    const stages = await screen.findByRole("group", { name: /^The flow to change/ });
    // A click alone: jsdom's mouse events lack the window the canvas's panning looks for.
    fireEvent.click(within(stages).getAllByText("tests")[0] as HTMLElement);
    expect(await screen.findByRole("group", { name: "The stage tests" })).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Where failed work goes back"), "build");
    await user.click(screen.getByRole("button", { name: "Back to it if it fails" }));
    expect(draft.edges).toEqual([
      "start -> build",
      "build -> tests",
      "tests -> merge",
      "merge -> end",
      { from: "tests", to: "build", on: "failed" },
    ]);
    expect(screen.getByRole("group", { name: "The stage tests" }).textContent).toContain(
      "From it: on to merge; back to build.",
    );
    // Renamed, in its place and in its edges.
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "unit{enter}");
    expect(Object.keys(draft.stages)).toEqual(["build", "unit", "merge"]);
    expect(draft.edges?.[4]).toEqual({ from: "unit", to: "build", on: "failed" });
    await user.click(screen.getByRole("button", { name: "Remove the stage" }));
    expect(draft.edges).toEqual(["start -> build", "merge -> end"]);
    expect(await screen.findByRole("group", { name: "Add a stage" })).toBeTruthy();
  });

  it("lets a group's maintainer change its flows, and nothing else", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "viewer", roles: ["viewer"] }];
    const part = {
      principles: [],
      skills: [],
      mcp: [],
      registries: [],
      stages: [],
      flows: [],
      flowPolicy: null,
      minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [], library: [] },
      models: { aliases: {}, allowed: [] },
      runs: {},
      costs: {},
      autonomy: {},
    };
    answers["GET /policies"] = () => [
      200,
      {
        ...part,
        budget: null,
        limited: [],
        builtinStages: [],
        builtinFlows: [],
        groups: [
          {
            ...part,
            name: "web",
            description: null,
            projects: ["shop"],
            maintainers: ["user:viewer@example.com"],
            budget: null,
          },
        ],
        maintains: ["web"],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    open("/library?part=guardrails&scope=web");
    expect(await screen.findByRole("button", { name: "Add a flow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a stage" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save the policy" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save the minimum" })).toBeNull();
    expect(screen.getByText("Maintained by user:viewer@example.com.")).toBeTruthy();
  });

  it("sets which flows projects may take", async () => {
    let flowPolicy: unknown = null;
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        stages: [],
        flows: [
          {
            name: "standard",
            title: "Standard",
            description: null,
            versions: [{ version: 1, stages: {}, edges: null }],
            draft: null,
          },
        ],
        flowPolicy,
        minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        builtinFlows: [
          {
            name: "quick",
            title: "Straight to code",
            description: "",
            version: 1,
            stages: {},
            edges: null,
          },
        ],
        groups: [],
        projects: ["shop"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions: [],
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/flow-policy"] = ({ body }) => {
      sent.push(body);
      flowPolicy = { rules: [], offer: [], ...(body as object) };
      return [200, { version: 2 }];
    };
    open("/library?part=guardrails");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: /^Choose/ }));
    await user.click(screen.getByRole("button", { name: "Save the policy" }));
    expect(screen.getByRole("alert").textContent).toBe("Offer at least one flow.");
    await user.click(screen.getByRole("checkbox", { name: /org:\/\/standard/ }));
    await user.click(screen.getByRole("checkbox", { name: /nightmill:\/\/quick/ }));
    await user.click(screen.getByRole("button", { name: "Save the policy" }));
    await waitFor(() =>
      expect(sent).toEqual([{ mode: "choose", offer: ["org://standard", "nightmill://quick"] }]),
    );
    await user.click(screen.getByRole("radio", { name: /^Enforced/ }));
    const rules = screen.getByLabelText(/^Other flows by labels/);
    await user.type(rules, "bug");
    await user.click(screen.getByRole("button", { name: "Save the policy" }));
    expect(screen.getByRole("alert").textContent).toMatch(/^Write each rule as labels -> flow/);
    await user.clear(rules);
    await user.type(rules, "bug, defect -> nightmill://quick");
    await user.click(screen.getByRole("button", { name: "Save the policy" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({
        mode: "enforced",
        flow: "org://standard",
        rules: [{ labels: ["bug", "defect"], flow: "nightmill://quick" }],
      }),
    );
  });

  it("lets a project off a rule until a day, and shows each project's compliance", async () => {
    let exceptions: unknown[] = [];
    answers["GET /policies"] = () => [
      200,
      {
        principles: [],
        skills: [],
        mcp: [],
        minimum: { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] },
        models: { aliases: {}, allowed: [] },
        runs: {},
        budget: null,
        costs: {},
        limited: [],
        builtinStages: [],
        groups: [],
        projects: ["shop", "blog"],
        projectModels: {},
        projectRuns: {},
        projectCosts: {},
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        exceptions,
        changeable: true,
      },
    ];
    answers["GET /compliance"] = () => [
      200,
      {
        projects: [
          {
            project: "blog",
            groups: [],
            problem: "factory.yaml: no stage",
            notes: [],
            exceptions: [],
          },
          { project: "shop", groups: ["regulated"], problem: null, notes: [], exceptions },
        ],
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/exceptions"] = ({ body }) => {
      sent.push(body);
      exceptions = [{ ...(body as object), active: true }];
      return [200, { version: 2 }];
    };
    // Its own tab, kept in the address; the address before 1.0 still leads there.
    const { router } = open("/library?part=compliance");
    const user = userEvent.setup();
    expect(await screen.findByText("does not meet them")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/policies");
    expect(screen.getByText("factory.yaml: no stage")).toBeTruthy();
    await user.click(screen.getByRole("link", { name: "Guardrails" }));
    expect(await screen.findByText("No project is let off a rule.")).toBeTruthy();
    await user.type(screen.getByLabelText("Rule"), "stage:security-review");
    await user.type(screen.getByLabelText("Reason"), "No scanner for Elixir");
    await user.type(screen.getByLabelText("Owner"), "ops@example.com");
    await user.type(screen.getByLabelText("Last day"), "2027-01-31");
    await user.click(screen.getByRole("button", { name: "Add the exception" }));
    expect(await screen.findByRole("button", { name: "End it now" })).toBeTruthy();
    expect(sent).toEqual([
      {
        project: "shop",
        rule: "stage:security-review",
        reason: "No scanner for Elixir",
        owner: "ops@example.com",
        expires: "2027-01-31",
      },
    ]);

    // The search opens the tab that has the section.
    await user.keyboard("{Control>}k{/Control}");
    await user.type(within(screen.getByRole("dialog")).getByRole("combobox"), "budget for all");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("region", { name: "Budget" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Spending" }).getAttribute("aria-current")).toBe(
      "page",
    );
    // Only one tab is open, though Guidance's address is part of every other's.
    expect(screen.getByRole("link", { name: "Guidance" }).getAttribute("aria-current")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement?.id).toBe("budget-title"));
  });

  it("keeps the organization's principles in the policies", async () => {
    let principles = [{ name: "security", text: "Never log secrets.", required: true }];
    let skills: unknown[] = [];
    let mcp: string[] = [];
    let registries: string[] = [];
    let minimum = { gate: "auto", autoApprove: "medium", autoMerge: true, stages: [] as string[] };
    let limited: unknown[] = [];
    let groups: { name: string; projects: string[]; [key: string]: unknown }[] = [];
    let runs: { max?: number; priority?: string } = {};
    let budget: unknown = null;
    let costs: Record<string, unknown> = {};
    let projectCosts: Record<string, unknown> = {};
    answers["GET /policies"] = () => [
      200,
      {
        principles,
        skills,
        mcp,
        registries,
        minimum,
        models: { aliases: {}, allowed: [] },
        runs,
        budget,
        costs,
        limited,
        builtinStages: [
          {
            name: "security-review",
            title: "Security review",
            description: "Looks for security problems the change brings in.",
          },
          { name: "docs-review", title: "Documentation review", description: "Checks the docs." },
        ],
        groups,
        projects: ["shop", "blog"],
        projectModels: {},
        projectRuns: {},
        projectCosts,
        costDefaults: { ticketUsd: 50, unusual: 3 },
        autonomyDefaults: { failureRate: 0.2, reworkRate: 0.5, window: 20 },
        changeable: true,
      },
    ];
    const sent: unknown[] = [];
    answers["PUT /policies/principles/style"] = ({ body }) => {
      sent.push(body);
      principles = [
        ...principles,
        { name: "style", ...(body as { text: string; required: boolean }) },
      ];
      return [200, { version: 2 }];
    };
    open("/");
    const user = userEvent.setup();
    const sidebar = await screen.findByRole("navigation", { name: "Main" });
    await user.click(within(sidebar).getByRole("link", { name: "Policies" }));
    const tab = (name: string) => user.click(screen.getByRole("link", { name }));
    expect(await screen.findByText("required: every project")).toBeTruthy();
    expect(screen.getByText("Never log secrets.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add a principle" }));
    await user.type(screen.getByLabelText("Name"), "security");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "There is a principle security",
    );
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Style");
    await user.type(screen.getByLabelText("The principle, in Markdown"), "Short functions.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("org://style")).toBeTruthy();
    expect(sent).toEqual([{ text: "Short functions.", required: false }]);

    answers["PUT /policies/skills/release-notes"] = ({ body }) => {
      sent.push(body);
      skills = [{ name: "release-notes", ...(body as object) }];
      return [200, { version: 3 }];
    };
    await user.click(screen.getByRole("button", { name: "Add a skill" }));
    await user.type(screen.getByLabelText("Name"), "release-notes");
    await user.type(screen.getByLabelText("When to use it"), "When release notes are asked for.");
    await user.type(screen.getByLabelText("The instructions, in Markdown"), "Group by feature.");
    await user.click(screen.getByLabelText("Required: the agents of every project may use it."));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("When release notes are asked for.")).toBeTruthy();
    expect(sent.at(-1)).toEqual({
      text: "Group by feature.",
      required: true,
      description: "When release notes are asked for.",
    });

    // How many runs at once each project may have.
    answers["PUT /policies/runs"] = ({ body }) => {
      sent.push(body);
      runs = { max: (body as { max: number }).max };
      return [200, { version: 4 }];
    };
    await tab("Spending");
    const runsAtOnce = await screen.findByRole("region", { name: "Runs at once" });
    expect(within(runsAtOnce).getByText("No limit")).toBeTruthy();
    await user.click(within(runsAtOnce).getByRole("button", { name: "Change…" }));
    await user.type(screen.getByLabelText("At most at once"), "2");
    await user.click(within(runsAtOnce).getByRole("button", { name: "Save" }));
    expect(await within(runsAtOnce).findByText("At most 2 at once")).toBeTruthy();
    expect(sent.at(-1)).toEqual({ max: 2, priority: null });

    // A project's own limit and priority, before its groups' and the policies'.
    answers["PUT /projects/blog/runs"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 4 }];
    };
    await user.selectOptions(screen.getByLabelText("Runs of the project"), "blog");
    const projectRuns = screen.getByRole("region", { name: "Runs at once in blog" });
    await user.click(within(projectRuns).getByRole("button", { name: "Change…" }));
    await user.selectOptions(within(projectRuns).getByLabelText("Priority"), "high");
    await user.click(within(projectRuns).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ max: null, priority: "high" }));

    // When nightmill tightens a project's autonomy.
    answers["PUT /policies/autonomy"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 5 }];
    };
    await tab("Guardrails");
    const autonomy = screen.getByRole("region", { name: "Autonomy" });
    expect(autonomy.textContent).toContain("Failed after the merge: 20% (the default)");
    await user.click(within(autonomy).getByRole("button", { name: "Change…" }));
    await user.type(within(autonomy).getByLabelText(/percent failed after the merge/), "10");
    await user.click(within(autonomy).getAllByLabelText("never for this")[1] as HTMLElement);
    await user.type(within(autonomy).getByLabelText("Of how many merged tickets"), "30");
    await user.click(within(autonomy).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({ failureRate: 0.1, reworkRate: null, window: 30 }),
    );

    // What all projects may spend together.
    answers["PUT /policies/budget"] = ({ body }) => {
      sent.push(body);
      // As the server keeps it: without what is not set.
      budget = Object.fromEntries(Object.entries(body as object).filter(([, v]) => v !== null));
      return [200, { version: 5 }];
    };
    await tab("Spending");
    const spending = screen.getByRole("region", { name: "Budget" });
    expect(within(spending).getByText("No budget")).toBeTruthy();
    await user.click(within(spending).getByRole("button", { name: "Change…" }));
    await user.type(screen.getByLabelText("Per month (USD)"), "500");
    await user.clear(screen.getByLabelText("Alerts at (%)"));
    await user.type(screen.getByLabelText("Alerts at (%)"), "50, 90%");
    await user.click(within(spending).getByRole("button", { name: "Save" }));
    expect(await within(spending).findByText("$500 a month, alerts at 50%, 90%")).toBeTruthy();
    expect(sent.at(-1)).toEqual({ dayUsd: null, monthUsd: 500, alerts: [50, 90] });

    // What a ticket may cost before a person looks, and when costs are unusual.
    answers["PUT /policies/costs"] = ({ body }) => {
      sent.push(body);
      costs = body as typeof costs;
      return [200, { version: 5 }];
    };
    const ticketCosts = screen.getByRole("region", { name: "Costs of a ticket" });
    expect(
      within(ticketCosts).getByText(
        "$50 a ticket (the default); at 3 times the usual (the default)",
      ),
    ).toBeTruthy();
    await user.click(within(ticketCosts).getByRole("button", { name: "Change…" }));
    await user.selectOptions(within(ticketCosts).getByLabelText("Limit per ticket: how"), "set");
    await user.type(within(ticketCosts).getByLabelText("Limit per ticket"), "120");
    await user.selectOptions(within(ticketCosts).getByLabelText("Unusual costs: how"), "none");
    await user.click(within(ticketCosts).getByRole("button", { name: "Save" }));
    expect(
      await within(ticketCosts).findByText("$120 a ticket; no alert for unusual costs"),
    ).toBeTruthy();
    expect(sent.at(-1)).toEqual({ ticketUsd: 120, unusual: null });
    // One project's own: back to the level above for the limit.
    answers["PUT /projects/blog/costs"] = ({ body }) => {
      sent.push(body);
      projectCosts = { blog: body };
      return [200, { version: 6 }];
    };
    await user.selectOptions(screen.getByLabelText("Costs of the project"), "blog");
    const blog = screen.getByRole("region", { name: "Costs of a ticket in blog" });
    await user.click(within(blog).getByRole("button", { name: "Change…" }));
    await user.selectOptions(within(blog).getByLabelText("Unusual costs: how"), "set");
    await user.type(within(blog).getByLabelText("Unusual costs"), "5");
    await user.click(within(blog).getByRole("button", { name: "Save" }));
    expect(sent.at(-1)).toEqual({ unusual: 5 });
    expect(
      await within(blog).findByText(
        "ticket limit as its groups' and the policies'; at 5 times the usual",
      ),
    ).toBeTruthy();

    answers["PUT /policies/mcp"] = ({ body }) => {
      sent.push(body);
      mcp = (body as { servers: string[] }).servers;
      return [200, { version: 4 }];
    };
    await tab("Tools and models");
    const servers = screen.getByRole("region", { name: "MCP servers" });
    await user.click(within(servers).getByRole("button", { name: "Change…" }));
    await user.type(screen.getByLabelText(/Names, as in/), "docs, sentry");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("sentry")).toBeTruthy();
    expect(sent.at(-1)).toEqual({ servers: ["docs", "sentry"] });

    answers["PUT /policies/registries"] = ({ body }) => {
      sent.push(body);
      registries = (body as { registries: string[] }).registries;
      return [200, { version: 5 }];
    };
    const packages = screen.getByRole("region", { name: "Package registries" });
    expect(packages.textContent).toContain("None: each project may read only those");
    await user.click(within(packages).getByRole("button", { name: "Change…" }));
    await user.type(within(packages).getByLabelText(/Names, as in/), "npm-internal");
    await user.click(within(packages).getByRole("button", { name: "Save" }));
    expect(await within(packages).findByText("npm-internal")).toBeTruthy();
    expect(sent.at(-1)).toEqual({ registries: ["npm-internal"] });

    await tab("Guardrails");
    answers["PUT /policies/minimum"] = ({ body, url }) => {
      if (url.searchParams.get("preview") === "true") {
        return [
          200,
          {
            preview: [
              {
                project: "shop",
                before: { problem: null, notes: [] },
                after: { problem: null, notes: ["risk: does not merge by itself"] },
              },
            ],
          },
        ];
      }
      sent.push(body);
      minimum = body as typeof minimum;
      limited = [{ project: "shop", notes: ["risk: does not merge by itself"] }];
      return [200, { version: 5 }];
    };
    await user.click(screen.getByLabelText(/count as/));
    await user.selectOptions(
      screen.getByLabelText("The most a project may approve by itself"),
      "low",
    );
    await user.click(screen.getByLabelText(/Projects may merge by themselves/));
    await user.click(screen.getByLabelText(/Security review/));
    // A check every pipeline runs, and the only network profiles projects may use.
    await user.click(screen.getByRole("button", { name: "Add a check" }));
    await user.type(screen.getByLabelText("Name of check 1"), "secrets");
    await user.type(screen.getByLabelText("Command of check 1"), "gitleaks detect");
    await user.click(screen.getByLabelText(/Projects may only use these profiles/));
    await user.type(screen.getByLabelText("Allowed network profiles"), "npm, pypi");
    // First what it would do, with nothing saved.
    const before = sent.length;
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("What it would change (nothing is saved yet)")).toBeTruthy();
    expect(screen.getByText("risk: does not merge by itself")).toBeTruthy();
    expect(sent).toHaveLength(before);
    await user.click(screen.getByLabelText(/Stages choose only their agent/));
    await user.click(screen.getByRole("button", { name: "Save the minimum" }));
    expect(await screen.findByText("shop: risk: does not merge by itself")).toBeTruthy();
    expect(sent.at(-1)).toEqual({
      gate: "review",
      autoApprove: "low",
      autoMerge: false,
      fixedAgents: true,
      stages: ["security-review"],
      library: [],
      suites: { secrets: { command: "gitleaks detect", network: [] } },
      networks: ["npm", "pypi"],
    });

    // A project group, with its own part of the policies.
    const empty = {
      principles: [],
      skills: [],
      mcp: [],
      minimum,
      models: { aliases: {}, allowed: [] },
      runs: {},
      budget: null,
      costs: {},
    };
    answers["PUT /policies/groups/regulated"] = ({ body }) => {
      sent.push(body);
      groups = [
        {
          name: "regulated",
          description: "Payments",
          ...empty,
          ...(body as object),
          projects: ["shop"],
        },
      ];
      return [200, { version: 6 }];
    };
    await user.click(screen.getByRole("button", { name: "New project group…" }));
    await user.type(screen.getByLabelText("Name"), "regulated");
    await user.type(screen.getByLabelText("What it is for"), "Payments");
    await user.click(screen.getByLabelText("shop"));
    await user.type(screen.getByLabelText(/^Maintainers/), "user:ada@example.com");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Project group regulated")).toBeTruthy();
    expect(sent.at(-1)).toEqual({
      description: "Payments",
      projects: ["shop"],
      maintainers: ["user:ada@example.com"],
    });
    expect(screen.getByRole("button", { name: "regulated", pressed: true })).toBeTruthy();
    // A group has no compliance of its own; the scope stays when the tab changes.
    expect(screen.queryByRole("link", { name: "Compliance" })).toBeNull();
    await tab("Guidance");
    expect(screen.getByRole("button", { name: "regulated", pressed: true })).toBeTruthy();

    answers["PUT /policies/groups/regulated/principles/pci"] = ({ body }) => {
      sent.push(body);
      const group = groups[0];
      if (group) group.principles = [{ name: "pci", ...(body as object) }];
      return [200, { version: 7 }];
    };
    await user.click(screen.getByRole("button", { name: "Add a principle" }));
    await user.type(screen.getByLabelText("Name"), "pci");
    await user.type(screen.getByLabelText("The principle, in Markdown"), "Cards stay in payments.");
    await user.click(screen.getByLabelText(/every project in regulated follow it/));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("required: every project in regulated")).toBeTruthy();
    expect(sent.at(-1)).toEqual({ text: "Cards stay in payments.", required: true });
  });
});

describe("board", () => {
  it("says when nightmill cannot read a project's tickets, and why to an administrator", async () => {
    answers["GET /projects"] = () => [
      200,
      {
        projects: [
          project({
            problem: {
              reason: "Jira: fetch failed: getaddrinfo ENOTFOUND acme.atlassian.net",
              since: AT,
            },
          }),
          project({ slug: "blog", name: "Blog" }),
        ],
      },
    ];
    answers["GET /tickets"] = () => [200, { tickets: [], more: false }];
    open("/");
    const alert = await screen.findByText(/cannot read the tickets of Shop/);
    expect(alert.textContent).toContain("ENOTFOUND acme.atlassian.net");
    expect(screen.queryByText(/cannot read the tickets of Blog/)).toBeNull();
  });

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
    open("/board");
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
    expect(screen.getByText("Nothing waits to start.")).toBeTruthy();
    // Several projects: each card says whose it is, by the project's name.
    expect(cards("In progress")[0]).toContain("Shop");
  });

  it("shows a ticket once that finishes between two requests", async () => {
    answers["GET /tickets"] = ({ url }) => {
      const active = url.searchParams.get("status")?.includes("running");
      const now = active ? ticket() : ticket({ status: "done", stage: null, phase: null });
      return [200, { tickets: [now], more: false }];
    };
    open("/board");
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
    const { router } = open("/board");
    expect(await screen.findByRole("link", { name: "$3.00 spent in all" })).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Project"), "blog");
    await screen.findByRole("link", { name: "$1.00 spent in all" });
    expect(router.state.location.search).toEqual({ project: "blog" });
    await waitFor(() => expect([...asked]).toEqual([null, "blog"]));
  });

  it("is where the board's old addresses lead", async () => {
    const { router } = open("/?project=blog");
    await screen.findByRole("heading", { name: "Tickets" });
    expect(router.state.location.pathname).toBe("/board");
    expect(router.state.location.search).toEqual({ project: "blog" });
  });
});

describe("tasks", () => {
  it("shows when tasks are due, and starts one", async () => {
    const update = {
      project: "shop",
      name: "update",
      description: "Update dependencies",
      trigger: "0 6 * * 1 (Europe/Berlin)",
      next: AT,
      startable: true,
      problem: null,
      busy: false,
      last: null,
    };
    const last = { id: "t9", externalId: "a11y-3", status: "waiting", createdAt: AT };
    answers["GET /tasks"] = () => [
      200,
      { tasks: [update, { ...update, name: "a11y", busy: true, last }] },
    ];
    answers["POST /projects/shop/tasks/update/start"] = () => [409, { error: "still open" }];
    const { router } = open("/tasks");
    const item = async (name: string) =>
      within((await screen.findByText(`shop/${name}`)).closest("li") as HTMLElement);
    const a11y = await item("a11y");
    expect(a11y.getByRole("link", { name: "a11y-3" })).toBeTruthy();
    expect(a11y.getByRole<HTMLButtonElement>("button").disabled).toBe(true);

    const row = await item("update");
    await userEvent.click(row.getByRole("button", { name: "Start now" }));
    expect((await row.findByRole("alert")).textContent).toBe("still open");
    answers["POST /projects/shop/tasks/update/start"] = () => [200, detail()];
    answers["GET /tickets/t1"] = () => [200, detail()];
    answers["GET /runs/r1/log"] = () => [200, log([])];
    await userEvent.click(row.getByRole("button", { name: "Start now" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/tickets/t1"));
  });
});

describe("the pipeline of a ticket", () => {
  it("marks the stages done, the current one, and a deploy stage's environments", async () => {
    answers["GET /tickets/t1"] = () => [
      200,
      detail({
        stage: "deploy",
        environment: "production",
        status: "waiting",
        phase: "gate",
        runs: [run({ stage: "implement" }), run({ id: "r2", stage: "tests" })],
        pipeline: [
          { name: "implement", kind: "agent", environments: [], gate: "code" },
          { name: "tests", kind: "tests", environments: [], gate: "verification" },
          {
            name: "deploy",
            kind: "deploy",
            environments: ["staging", "production"],
            gate: "deploy",
          },
          { name: "sign-off", kind: "manual", environments: [], gate: "code" },
        ],
      }),
    ];
    answers["GET /runs/r1/log"] = () => [200, log([])];
    open("/tickets/t1");
    const steps = await screen.findByRole("list", { name: "Steps" });
    const items = within(steps)
      .getAllByRole("listitem")
      .filter((item) => item.parentElement === steps);
    expect(items.map((item) => item.querySelector(".font-medium")?.textContent)).toEqual([
      "implement",
      "tests",
      "deploy",
      "sign-off",
    ]);
    expect(items[0]?.textContent).toContain("done: Passed");
    expect(items[3]?.textContent).toContain("to come: Next");
    const current = steps.querySelectorAll('[aria-current="step"]');
    expect([...current].map((each) => each.textContent)).toEqual([
      expect.stringContaining("waits for a person: Waits for a review"),
      "waits for a person: production",
    ]);
    expect(within(steps).getByRole("list", { name: "Environments of deploy" }).textContent).toBe(
      "done: stagingwaits for a person: production",
    );
  });
});

describe("the flow of a ticket", () => {
  it("draws the flow it takes, with how far it got in each stage", async () => {
    const stage = (name: string, kind: "agent" | "tests" | "merge", detail: string) => ({
      id: name,
      type: "stage" as const,
      stage: { name, kind, detail },
    });
    answers["GET /tickets/t1"] = () => [
      200,
      detail({
        stage: "tests",
        status: "running",
        phase: "running",
        runs: [run({ stage: "implement" }), run({ id: "r2", stage: "tests", status: "running" })],
        pipeline: [
          { name: "implement", kind: "agent", environments: [], gate: "code" },
          { name: "tests", kind: "tests", environments: [], gate: "verification" },
          { name: "merge", kind: "merge", environments: [], gate: "code" },
        ],
        flow: {
          nodes: [
            { id: "@start", type: "start" },
            stage("implement", "agent", "developer"),
            stage("tests", "tests", "unit"),
            stage("merge", "merge", ""),
            { id: "@end", type: "end" },
          ],
          edges: [
            { from: "@start", to: "implement", on: "passed" },
            { from: "implement", to: "tests", on: "passed" },
            { from: "tests", to: "merge", on: "passed" },
            { from: "merge", to: "@end", on: "passed" },
            { from: "tests", to: "implement", on: "failed" },
          ],
        },
      }),
    ];
    answers["GET /runs/r1/log"] = () => [200, log([])];
    answers["GET /runs/r2/log"] = () => [200, log([])];
    open("/tickets/t1");
    const user = userEvent.setup();
    // The steps stay first: they read on small screens and to screen readers.
    expect(await screen.findByRole("list", { name: "Steps" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Its flow" }));
    const picture = await screen.findByRole("img", {
      name: "The flow: implement, then tests, then merge.",
    });
    expect(within(picture).getByText("Passed").className).toContain("text-success");
    expect(within(picture).getByText("Next").className).toContain("text-muted-foreground");
    await user.click(screen.getByRole("button", { name: "Steps" }));
    expect(await screen.findByRole("list", { name: "Steps" })).toBeTruthy();
  });
});

describe("the page of a ticket", () => {
  it("puts what a person has to do in one place, and leads back to the project's tickets", async () => {
    answers["GET /runs/r1/log"] = () => [200, log([])];
    const waiting = ticket({
      status: "waiting",
      phase: "gate",
      reason: "The change is ready.",
      risk: { level: "medium", reasons: [{ level: "medium", text: "touches login", paths: [] }] },
      may: { decide: true, answer: false },
    });
    answers["GET /tickets/t1"] = () => [200, detail(waiting)];
    const { router } = open("/tickets/t1");
    const panel = await screen.findByRole("region", { name: "Ready for your review" });
    expect(within(panel).getByText("The change is ready.")).toBeTruthy();
    expect(within(panel).getByText(/touches login/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Approve…" })).toBeTruthy();
    await userEvent.click(screen.getByRole("link", { name: "← Tickets of shop" }));
    await screen.findByRole("heading", { name: "Tickets" });
    expect(router.state.location.search).toEqual({ project: "shop" });
  });

  it("has no such place while an agent works", async () => {
    answers["GET /runs/r1/log"] = () => [200, log([])];
    answers["GET /tickets/t1"] = () => [200, detail()];
    open("/tickets/t1");
    await screen.findByRole("heading", { name: "Add a cart" });
    expect(screen.queryByRole("region", { name: /review|asks|person|Stuck/ })).toBeNull();
  });
});

describe("delivery", () => {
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
      leadTimeHours: { median: 5.4, p85: 60 },
      autonomous: 3,
      interventions: 1,
      rework: 1,
      failures: 1,
      costMicroUsd: 8e6,
      alerts: 2,
    };
    const asked: string[] = [];
    answers["GET /delivery"] = ({ url }) => {
      asked.push(url.searchParams.get("weeks") ?? "");
      return [
        200,
        {
          scopes: [
            { kind: "all", name: "all projects", weeks: [{ ...quiet, week: "2026-12-14" }, busy] },
            { kind: "group", name: "web", weeks: [{ ...quiet, week: "2026-12-14" }, busy] },
            {
              kind: "project",
              name: "shop",
              weeks: [
                { ...quiet, week: "2026-12-14" },
                { ...quiet, week: "2026-12-21" },
              ],
            },
          ],
        },
      ];
    };
    const { router } = open("/delivery");
    expect(await screen.findByText("Accepted tickets")).toBeTruthy();
    const figure = (label: string) =>
      screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
    expect(figure("Accepted tickets")).toBe("4");
    expect(figure("Autonomous")).toBe("75%");
    expect(figure("With interventions")).toBe("25%");
    expect(figure("Change failure rate")).toBe("25%");
    expect(figure("Cost per accepted ticket")).toBe("$2.00");
    expect(figure("Production alerts per accepted ticket")).toBe("0.50");
    const rows = screen.getAllByRole("row").map((row) => row.textContent);
    // The latest week first.
    expect(rows[1]).toBe("2026-12-214" + "5 h / 2.5 d" + "75%25%25%25%$2.002");
    expect(rows[2]).toBe("2026-12-140– / ––––––0");

    await userEvent.selectOptions(screen.getByLabelText("Of"), "project:shop");
    await waitFor(() => expect(figure("Accepted tickets")).toBe("0"));
    expect(router.state.location.search).toEqual({ scope: "project:shop" });
    await userEvent.selectOptions(screen.getByLabelText("Over"), "26");
    await waitFor(() => expect(asked.at(-1)).toBe("26"));
  });
});

describe("costs", () => {
  it("shows budgets and what stages and models cost in the chosen period", async () => {
    const cost = { project: "shop", model: "m-1", runs: 3, inputTokens: 1200, outputTokens: 300 };
    answers["GET /costs"] = ({ url }) => [
      200,
      {
        costs:
          url.searchParams.get("period") === "month"
            ? [
                { ...cost, stage: "implement", costMicroUsd: 4e6 },
                { ...cost, stage: "plan", costMicroUsd: 2e6 },
              ]
            : [],
        budgets: [
          {
            scope: "group web",
            budgets: [{ period: "month", limitMicroUsd: 10e6, spentMicroUsd: 6e6 }],
          },
          {
            scope: "all projects",
            budgets: [{ period: "day", limitMicroUsd: 1e6, spentMicroUsd: 2e6 }],
          },
        ],
      },
    ];
    const { router } = open("/costs");
    const shared = within(await screen.findByRole("region", { name: "Budgets above projects" }));
    expect(shared.getByText("group web: $6.00 of $10.00 this month")).toBeTruthy();
    expect(shared.getByText("All projects: $2.00 of $1.00 today")).toBeTruthy();
    expect(shared.getAllByText("Used up")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Download as CSV" }).getAttribute("href")).toMatch(
      /^\/api\/v1\/costs\/export\?from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-\d{2}$/,
    );
    const shop = within(await screen.findByRole("region", { name: "Shop" }));
    await shop.findByText("$6.00 of $5.00 this month");
    expect(shop.getByText("Used up")).toBeTruthy();
    const rows = await shop.findAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "StageModelRunsTokens in / outCost",
      "implementm-131.2K / 300$4.00",
      "planm-131.2K / 300$2.00",
      "Total$6.00",
    ]);
    const blog = within(screen.getByRole("region", { name: "Blog" }));
    expect(blog.getByText("No budget set.")).toBeTruthy();
    expect(blog.getByText("No finished runs in this period.")).toBeTruthy();

    await userEvent.selectOptions(screen.getByLabelText("Period"), "all");
    await waitFor(() => expect(shop.queryByRole("table")).toBeNull());
    expect(router.state.location.search).toEqual({ period: "all" });
  });
});

describe("ticket", () => {
  it("shows runs, history and the log of the latest run", async () => {
    answers["GET /tickets/t1"] = () => [
      200,
      detail({
        status: "waiting",
        phase: "gate",
        change: {
          id: "7",
          url: "https://example.com/pull/7",
          sha: "a",
          related: [{ name: "lib", id: "3", url: "https://example.com/lib/pull/3", sha: "b" }],
        },
        runs: [
          run({
            id: "r3",
            stage: "deploy.staging",
            model: null,
            pipelineUrl: "https://github.com/acme/shop/actions/runs/9",
            status: "running",
            finishedAt: null,
          }),
          run({ status: "failed", error: "timeout" }),
          run({ id: "r2", attempt: 2, model: "vertex/opus", failoverFrom: "claude-opus-5-5" }),
        ],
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
    expect(screen.getByText("instead of claude-opus-5-5")).toBeTruthy();
    expect(screen.getByRole("link", { name: "CI pipeline" }).getAttribute("href")).toBe(
      "https://github.com/acme/shop/actions/runs/9",
    );
    expect(screen.getByText("Bash")).toBeTruthy();
    expect(screen.getByText("Ada (a.ts:3): Rename it")).toBeTruthy();
    expect(screen.getAllByText("7m 5s")).toHaveLength(2);
    const link = screen.getByRole("link", { name: "Pull request #7" });
    expect(link.getAttribute("href")).toBe("https://example.com/pull/7");
    // And the one in another repository that goes with it.
    const lib = screen.getByRole("link", { name: "lib #3" });
    expect(lib.getAttribute("href")).toBe("https://example.com/lib/pull/3");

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

describe("deciding", () => {
  const gate = (fields: Partial<TicketView> = {}) =>
    ticket({ status: "waiting", phase: "gate", attempt: 2, summary: "Added the cart.", ...fields });
  /** The server's tickets; what is posted is recorded, and changes the first one to `after`. */
  const serve = (tickets: TicketView[], after: Partial<TicketView> = {}) => {
    const posted: { action: string; body: unknown }[] = [];
    answers["GET /tickets"] = ({ url }) => {
      const status = url.searchParams.get("status")?.split(",") ?? [];
      return [200, { tickets: tickets.filter((t) => status.includes(t.status)), more: false }];
    };
    for (const action of ["decision", "answers", "retry", "cancel", "give-back"]) {
      answers[`POST /tickets/t1/${action}`] = ({ body }) => {
        posted.push({ action, body });
        tickets[0] = { ...(tickets[0] as TicketView), ...after };
        return [200, { ...detail(), ...tickets[0] }];
      };
    }
    return { posted, tickets };
  };
  const button = (name: string) => screen.getByRole("button", { name });

  it("says what Home's figures count: all projects for administrators, else one's own", async () => {
    serve([]);
    open("/");
    const glance = await screen.findByRole("list", { name: "At a glance" });
    await waitFor(() => expect(glance.textContent).toContain("Agents at work · all projects"));
    cleanup();
    answers["GET /session"] = () => [200, { ...USER, role: "viewer", roles: ["viewer"] }];
    open("/");
    const mine = await screen.findByRole("list", { name: "At a glance" });
    await waitFor(() => expect(mine.textContent).toContain("Spent this month · your projects"));
  });

  it("puts a ticket aside for later, until it waits for something else", async () => {
    serve([
      gate({ id: "t1", since: "2026-01-02T12:00:00.000Z" }),
      gate({ id: "t2", title: "Other" }),
    ]);
    let snoozes: { ticketId: string; since: string; until: string }[] = [];
    const put: unknown[] = [];
    answers["GET /snoozes"] = () => [200, { snoozes }];
    answers["PUT /tickets/t1/snooze"] = ({ body }) => {
      put.push(body);
      const { until } = body as { until: string };
      snoozes = [{ ticketId: "t1", since: "2026-01-02T12:00:00.000Z", until }];
      return [204, undefined];
    };
    answers["DELETE /tickets/t1/snooze"] = () => {
      snoozes = [];
      return [204, undefined];
    };
    const { client } = open("/");
    await userEvent.selectOptions(
      await screen.findByRole("combobox", { name: "Put Add a cart aside" }),
      "tomorrow",
    );
    const aside = await screen.findByRole("list", { name: "Put aside" });
    expect(aside.textContent).toContain("Add a cart");
    expect(new Date((put[0] as { until: string }).until).getHours()).toBe(9);
    const needs = screen.getByRole("region", { name: "To decide" });
    expect(within(needs).queryByText("Add a cart")).toBeNull();
    expect(within(needs).getByText("Other")).toBeTruthy();
    // Once it waits anew, such as after a rework, it shows again.
    snoozes = [{ ...(snoozes[0] as (typeof snoozes)[number]), since: "2026-01-01T00:00:00.000Z" }];
    await client.invalidateQueries();
    await waitFor(() => expect(screen.queryByRole("list", { name: "Put aside" })).toBeNull());
    // Or at once, by hand.
    snoozes = [
      { ticketId: "t1", since: "2026-01-02T12:00:00.000Z", until: "2099-01-01T00:00:00.000Z" },
    ];
    await client.invalidateQueries();
    await userEvent.click(await screen.findByText(/Put aside for later: 1/));
    await userEvent.click(
      within(screen.getByRole("list", { name: "Put aside" })).getByRole("button", {
        name: "Show now",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("list", { name: "Put aside" })).toBeNull());
  });

  it("says what is left for a ticket ready to merge, and lets it be sent back", async () => {
    const { posted } = serve(
      [
        gate({
          phase: "merge",
          change: { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) },
        }),
      ],
      { phase: "running" },
    );
    open("/");
    expect(await screen.findByText(/Every stage passed\. Merge the pull request/)).toBeTruthy();
    // In a group of its own, with its status.
    const group = screen.getByRole("region", { name: "Ready to merge" });
    expect(within(group).getByText("Ready to merge", { selector: "span" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
    await userEvent.click(button("Request changes…"));
    await userEvent.type(screen.getByRole("textbox"), "Rename it");
    await userEvent.click(button("Request changes"));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.body).toMatchObject({ decision: "rejected", comment: "Rename it" });
  });

  it("lists what waits, longest first, and counts it", async () => {
    serve([
      gate({ since: "2026-01-02T12:00:00.000Z" }),
      ticket({
        id: "t2",
        title: "Stuck",
        status: "waiting",
        phase: "blocked",
        reason: "run 2 failed",
        since: "2026-01-01T12:00:00.000Z",
      }),
      ticket({ id: "t3", title: "Busy" }),
    ]);
    open("/inbox");
    await screen.findByText("Stuck");
    // The inbox is the first part of Home now.
    const needs = screen.getByRole("region", { name: "Needs you" });
    // Grouped by what each waits for; in a group, longest first.
    const titles = within(needs)
      .getAllByRole("heading", { level: 3 })
      .map((e) => e.textContent);
    expect(titles).toEqual(["To decide 1", "Add a cart", "Blocked 1", "Stuck"]);
    expect(screen.getByRole("link", { name: "Home, 2 waiting for a decision" })).toBeTruthy();
    expect(screen.getByText("2 tickets wait for your decision.")).toBeTruthy();
    expect(screen.getByText("Added the cart.")).toBeTruthy();
  });

  it("shows what an agent said about the risk", async () => {
    const rated = { level: "low", summary: "Only a text." } as const;
    const reasons = [{ level: "high" as const, text: "touches login", paths: ["src/login.ts"] }];
    const risk = { level: "low" as const, rated, reasons };
    const event = { type: "run.succeeded", stage: "x.risk", attempt: 1, risk } as const;
    const shown = detail({ phase: "merging", status: "running", risk });
    const history = [{ id: "9", at: AT, actor: { type: "agent" as const, name: null }, event }];
    answers["GET /tickets/t1"] = () => [200, { ...shown, history }];
    open("/tickets/t1");
    expect(await screen.findByText("Merging")).toBeTruthy();
    expect(screen.getByText("An agent rated it low: Only a text.")).toBeTruthy();
    expect(screen.getByText("x.risk: rated as low risk")).toBeTruthy();
  });

  it("approves the run that was shown, after asking", async () => {
    const { posted } = serve([gate()], { status: "done", stage: null, phase: null });
    open("/");
    await userEvent.click(await screen.findByRole("button", { name: "Approve…" }));
    expect(screen.getByText(/does not merge the pull request/)).toBeTruthy();
    expect(posted).toEqual([]);
    await userEvent.click(button("Approve"));
    await screen.findByText(/You are all caught up/);
    const body = { stage: "implementation", attempt: 2, decision: "approved", comment: "" };
    expect(posted).toEqual([{ action: "decision", body }]);
    expect(screen.getByRole("link", { name: "Home" })).toBeTruthy();
  });

  it("answers what the agent asks, with a suggestion, its own words or nothing", async () => {
    const questions = [
      { question: "405 or 404?", options: ["405", "404"], assumption: "405" },
      { question: "Allow header?", options: ["yes", "no"] },
      { question: "Also HEAD?", options: [] },
    ];
    const asking = gate({
      phase: "question",
      summary: null,
      questions,
      reason: "the agent has questions",
    });
    const { posted } = serve([asking], { status: "running", phase: "running", attempt: 3 });
    open("/");
    expect(await screen.findByText("Has questions")).toBeTruthy();
    expect(screen.getByText("Left empty, it will take: 405")).toBeTruthy();
    await userEvent.click(button("no"));
    expect(button("no").getAttribute("aria-pressed")).toBe("true");
    await userEvent.type(screen.getByLabelText("Also HEAD?"), "Like GET.");
    await userEvent.click(button("Send answers"));
    await screen.findByText(/You are all caught up/);
    expect(posted).toEqual([
      {
        action: "answers",
        body: { stage: "implementation", attempt: 2, answers: ["", "no", "Like GET."] },
      },
    ]);
  });

  it("asks for changes only with a comment", async () => {
    const { posted } = serve([gate()], { status: "running", phase: "running", attempt: 3 });
    open("/");
    await userEvent.click(await screen.findByRole("button", { name: "Request changes…" }));
    await userEvent.type(screen.getByLabelText("What should change?"), "  ");
    expect(button("Request changes").hasAttribute("disabled")).toBe(true);
    await userEvent.type(screen.getByLabelText("What should change?"), "Add a test.");
    await userEvent.click(button("Request changes"));
    await screen.findByText(/You are all caught up/);
    expect(posted[0]?.body).toMatchObject({ decision: "rejected", comment: "Add a test." });
  });

  it("keeps the comment, but decides nothing, if the ticket moves on meanwhile", async () => {
    const { posted, tickets } = serve([gate()]);
    const { client } = open("/");
    await userEvent.click(await screen.findByRole("button", { name: "Request changes…" }));
    await userEvent.type(screen.getByLabelText("What should change?"), "Add a test.");
    // A new run was made for someone else's review.
    tickets[0] = gate({ attempt: 3 });
    await client.invalidateQueries();
    await screen.findByText(/has moved on/);
    expect(button("Request changes").hasAttribute("disabled")).toBe(true);
    // Merged: it is not in the inbox any more.
    tickets[0] = gate({ status: "done", stage: null, phase: null });
    await client.invalidateQueries();
    await screen.findByRole("link", { name: "Home" });
    expect(screen.getByDisplayValue("Add a test.")).toBeTruthy();
    expect(screen.getByText(/has moved on/)).toBeTruthy();
    await userEvent.click(button("Back"));
    await screen.findByText(/You are all caught up/);
    expect(posted).toEqual([]);
  });

  it("approves low-risk changes together, and says which it could not", async () => {
    const low = { level: "low" as const, reasons: [] };
    const change = { id: "7", url: "https://example.com/pull/7", sha: "c".repeat(40) };
    const may = { decide: true, answer: false };
    const tickets = [
      gate({ id: "t1", title: "Fix a typo", risk: low, change, may }),
      gate({ id: "t2", title: "Rename a variable", risk: low, change, may }),
      gate({ id: "t3", title: "Leave out", risk: low, change, may }),
      // Not offered: medium risk, and one that may not be decided by this account.
      gate({ id: "t4", title: "Risky", risk: { level: "medium", reasons: [] }, change, may }),
      gate({
        id: "t5",
        title: "Not mine",
        risk: low,
        change,
        may: { decide: false, answer: false },
      }),
    ];
    answers["GET /tickets"] = () => [200, { tickets, more: false }];
    const posted: string[] = [];
    for (const id of ["t1", "t2", "t3"]) {
      answers[`POST /tickets/${id}/decision`] = ({ body }) => {
        posted.push(
          `${id} ${(body as { decision: string; attempt: number }).decision} ${(body as { attempt: number }).attempt}`,
        );
        return id === "t2" ? [409, { error: "it has moved on" }] : [200, detail({ id })];
      };
    }
    open("/inbox");
    const card = await screen.findByText("3 low-risk changes wait for you");
    const batch = within(card.closest("div") as HTMLElement);
    await userEvent.click(batch.getByRole("checkbox", { name: /Leave out/ }));
    await userEvent.click(batch.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(posted).toEqual(["t1 approved 2", "t2 approved 2"]));
    expect(await screen.findByText("Rename a variable: it has moved on")).toBeTruthy();
  });

  it("shows why the server refused", async () => {
    serve([gate()]);
    answers["POST /tickets/t1/decision"] = () => [403, { error: "only the approvers may" }];
    open("/inbox");
    await userEvent.click(await screen.findByRole("button", { name: "Approve…" }));
    await userEvent.click(button("Approve"));
    expect((await screen.findByRole("alert")).textContent).toBe("only the approvers may");
    expect(button("Approve")).toBeTruthy();
  });

  it("tries a blocked ticket again, and cancels after asking, on the ticket's page", async () => {
    const { posted, tickets } = serve([gate({ phase: "blocked", reason: "run 2 failed" })], {
      status: "running",
      phase: "running",
      reason: null,
    });
    answers["GET /tickets/t1"] = () => [200, { ...detail({ runs: [] }), ...tickets[0] }];
    open("/tickets/t1");
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Working");
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
    await userEvent.click(button("Cancel ticket…"));
    expect(posted.map(({ action }) => action)).toEqual(["retry"]);
    await userEvent.click(button("Cancel ticket"));
    await waitFor(() => expect(posted.map(({ action }) => action)).toEqual(["retry", "cancel"]));
  });
});

describe("taken over", () => {
  it("gives a ticket that a developer took over back to the agent, with what they did", async () => {
    const taken = ticket({
      status: "waiting",
      phase: "taken",
      reason: "Jo works on the branch by hand",
      may: { decide: true, answer: true },
    });
    const posted: unknown[] = [];
    answers["GET /tickets/t1"] = () => [200, { ...detail(), ...taken }];
    answers["POST /tickets/t1/give-back"] = ({ body }) => {
      posted.push(body);
      return [200, { ...detail(), ...taken, status: "running", phase: "running", reason: null }];
    };
    open("/tickets/t1");
    expect(await screen.findByText("Taken over")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Give back…" }));
    await userEvent.type(
      screen.getByLabelText("What did you do, and what is left?"),
      "Fixed the query",
    );
    await userEvent.click(screen.getByRole("button", { name: "Give back" }));
    await waitFor(() => expect(posted).toEqual([{ message: "Fixed the query" }]));
    await screen.findByText("Working");
  });
});

describe("change failures", () => {
  const merged = () =>
    detail({
      ...ticket({
        status: "done",
        phase: null,
        stage: null,
        change: { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) },
      }),
      failure: null,
    });

  it("reports that a merged change failed, and lets an administrator dismiss it", async () => {
    const posted: unknown[] = [];
    const failure = {
      source: "person" as const,
      commit: null,
      repository: null,
      reason: "Checkout broke",
      reportedBy: "Jo",
      at: AT,
      dismissed: null,
    };
    answers["GET /tickets/t1"] = () => [200, merged()];
    answers["POST /tickets/t1/failure"] = ({ body }) => {
      posted.push(body);
      return [200, { ...merged(), failure }];
    };
    answers["DELETE /tickets/t1/failure"] = () => [
      200,
      { ...merged(), failure: { ...failure, dismissed: { by: "Jo", at: AT } } },
    ];
    open("/tickets/t1");
    await userEvent.click(
      await screen.findByRole("button", { name: "Report a failure after the merge…" }),
    );
    await userEvent.type(
      screen.getByLabelText("What went wrong after the merge?"),
      "  Checkout broke ",
    );
    await userEvent.click(screen.getByRole("button", { name: "Report the failure" }));
    await waitFor(() => expect(posted).toEqual([{ reason: "Checkout broke" }]));
    expect(await screen.findByText("This change failed after it was merged")).toBeTruthy();
    expect(screen.getByText(/Reported by Jo/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Report a failure after the merge…" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Not a failure" }));
    expect(await screen.findByText("Not counted as a failure")).toBeTruthy();
    expect(screen.getByText(/dismissed by Jo/)).toBeTruthy();
    // Dismissed, it may be reported again.
    expect(screen.getByRole("button", { name: "Report a failure after the merge…" })).toBeTruthy();
  });

  it("shows a revert nightmill found, and offers viewers nothing", async () => {
    answers["GET /session"] = () => [200, { ...USER, role: "viewer", roles: ["viewer"] }];
    answers["GET /tickets/t1"] = () => [
      200,
      {
        ...merged(),
        failure: {
          source: "revert",
          commit: "b".repeat(40),
          repository: null,
          reason: 'Reverted on main by bbbbbbbbbbbb: Revert "Add a cart"',
          reportedBy: null,
          at: AT,
          dismissed: null,
        },
      },
    ];
    open("/tickets/t1");
    expect(await screen.findByText("This change failed after it was merged")).toBeTruthy();
    expect(screen.getByText(/Found by nightmill/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Not a failure" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Report a failure after the merge…" })).toBeNull();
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

describe("quality", () => {
  const quality = {
    project: "shop",
    stage: "implementation",
    model: "a/one",
    instructions: "abc1234",
    tickets: 4,
    accepted: 3,
    cancelled: 0,
    rounds: 1.25,
    costMicroUsd: 400_000,
    seconds: 65,
  };
  const comparison = {
    id: "e1",
    project: "shop",
    stage: "implementation",
    model: "a/two",
    promptRef: null,
    createdAt: AT,
    items: [
      {
        id: "t9",
        status: "done",
        reason: null,
        size: { files: 1, added: 3, deleted: 1 },
        seconds: 30,
        costMicroUsd: 100_000,
        reviewCostMicroUsd: 50_000,
        review: { approved: false, comments: 2 },
        original: {
          run: "r1",
          ticket: "t1",
          externalId: "0001-cart",
          title: "Add a cart",
          model: "a/one",
          outcome: "accepted",
          size: null,
          seconds: 60,
          costMicroUsd: 400_000,
        },
      },
    ],
  };

  it("shows how work was received, and compares runs with another model", async () => {
    const evals: unknown[] = [];
    const sent: unknown[] = [];
    answers["GET /quality"] = () => [200, { quality: [quality], evals }];
    answers["POST /projects/shop/evals"] = ({ body }) => {
      sent.push(body);
      evals.push(comparison);
      return [200, comparison];
    };
    // The models to compare with are those of the providers set up.
    answers["GET /setup/model"] = () => [
      200,
      { credentials: { a: { name: "a", source: "file" } } },
    ];
    answers["GET /setup/model/providers/a/models"] = () => [200, { models: ["one", "two"] }];
    open("/quality");
    expect(await screen.findByText("75%")).toBeTruthy();
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByRole("option", { name: "a/two" })).toBeTruthy());
    await user.selectOptions(screen.getByLabelText("Model"), "a/two");
    await user.click(screen.getByRole("button", { name: "Start" }));
    const result = within(await screen.findByRole("region", { name: /with a\/two/ }));
    expect(result.getByText("Changes requested (2)")).toBeTruthy();
    expect(result.getByText("0 of 1 approved by the agent review")).toBeTruthy();
    expect(sent).toEqual([
      { stage: "implementation", model: "a/two", runs: { last: 3 }, judge: true },
    ]);
  });

  it("repeats a single run from its ticket, and only for admins", async () => {
    answers["GET /quality"] = () => [200, { quality: [], evals: [] }];
    let sent: unknown;
    answers["POST /projects/shop/evals"] = ({ body }) => {
      sent = body;
      return [409, { error: "this run cannot be repeated" }];
    };
    const address = "/quality?run=r1&project=shop&stage=implementation";
    open(address);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Start" }));
    expect((await screen.findByRole("alert")).textContent).toBe("this run cannot be repeated");
    expect(sent).toEqual({ stage: "implementation", runs: { id: "r1" }, judge: true });

    cleanup();
    answers["GET /session"] = () => [200, { ...USER, role: "reviewer" }];
    open(address);
    expect(await screen.findByText("No ticket has finished yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });
});

describe("review", () => {
  const OLD = "a".repeat(40);
  const SHA = "b".repeat(40);
  const base = { from: null, removed: false, risks: [], notes: [], binary: false, cut: 0 };
  const changes = (fields: Partial<Changes> = {}): Changes => ({
    sha: SHA,
    url: "https://example.com/pull/7",
    rounds: [
      { sha: OLD, stage: "implementation", attempt: 1, at: AT },
      { sha: SHA, stage: "implementation", attempt: 2, at: AT },
    ],
    since: null,
    recordings: [],
    files: [
      {
        ...base,
        path: "src/login.ts",
        added: 1,
        deleted: 1,
        risks: [{ level: "high", text: "touches login" }],
        notes: ["has invisible characters in new lines"],
        quiet: null,
        hunks: [
          {
            title: "check()",
            lines: [
              { kind: "same", old: 4, new: 4, text: "before" },
              { kind: "deleted", old: 5, text: "old" },
              { kind: "added", new: 5, text: "new‮" },
            ],
          },
        ],
      },
      {
        ...base,
        path: "yarn.lock",
        added: 900,
        deleted: 1,
        quiet: "Lock file",
        hunks: [{ title: "", lines: [{ kind: "added", new: 1, text: "dependency" }] }],
      },
    ],
    review: {
      approved: true,
      feedback: [
        { author: "agent", path: "src/login.ts", line: 5, body: "Odd name." },
        { author: "agent", body: "In general fine." },
      ],
      criteria: [{ text: "Users can sign in", met: "no", evidence: "No test." }],
    },
    architecture: null,
    related: [],
    ...fields,
  });
  const change = (sha: string) => ({ id: "7", url: "https://example.com/pull/7", sha });
  const atGate = {
    phase: "gate",
    status: "waiting",
    attempt: 2,
    change: change(SHA),
    may: { decide: true, answer: true },
  } as const;

  beforeEach(() => {
    sessionStorage.clear();
    answers["GET /tickets/t1"] = () => [200, detail(atGate)];
    answers["GET /tickets/t1/changes"] = () => [200, changes()];
  });

  it("lists the files to jump to, and keeps the decision in view with the comments it sends", async () => {
    open("/tickets/t1/review");
    const user = userEvent.setup();
    const list = await screen.findByText("Files").then((s) => s.closest("details") as HTMLElement);
    // The ones worth a look first.
    expect(
      within(list)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["src/login.ts", "yarn.lock"]);
    await user.click(within(list).getByRole("link", { name: "yarn.lock" }));
    expect(document.activeElement?.id).toBe("file-yarn.lock");

    const decision = screen.getByRole("region", { name: "Decision" });
    expect(within(decision).getByRole("button", { name: "Approve…" })).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: "Comment on file" })[0] as HTMLElement);
    await user.type(screen.getByLabelText("Comment on src/login.ts"), "Rename it.");
    await user.click(screen.getByRole("button", { name: "Add comment" }));
    expect(
      within(decision).getByText("1 comment goes to the agent if you request changes."),
    ).toBeTruthy();
  });

  it("sums the change up first, with where to look at it", async () => {
    answers["GET /tickets/t1"] = () => [
      200,
      detail({
        ...atGate,
        summary: "Added a login form with validation. Also tidied the styles.",
        risk: { level: "low", reasons: [{ level: "low", text: "only styles", paths: [] }] },
        pipeline: [
          { name: "implementation", kind: "agent", environments: [], gate: "code" },
          { name: "preview", kind: "deploy", environments: ["pr"], gate: "deploy" },
        ],
        stage: "preview",
        runs: [
          run({ stage: "implementation", status: "succeeded" }),
          run({ stage: "preview.pr", status: "succeeded" }),
        ],
        previews: [
          { stage: "preview", environment: "pr", url: "https://0001-cart.preview.example.com" },
        ],
      }),
    ];
    open("/tickets/t1/review");
    const brief = within(
      await screen
        .findByRole("heading", { name: "In short" })
        .then((h) => h.closest("div") as HTMLElement),
    );
    expect(brief.getByText("Added a login form with validation.")).toBeTruthy();
    expect(brief.getByText("2 files, +901 −2; 1 most likely not worth a look")).toBeTruthy();
    expect(brief.getByText("low: only styles")).toBeTruthy();
    expect(brief.getByText("implementation ✓ · preview ✓")).toBeTruthy();
    expect(brief.getByText("0 of 1 acceptance criteria met")).toBeTruthy();
    expect(brief.getByRole("link", { name: "https://0001-cart.preview.example.com" })).toBeTruthy();
  });

  it("shows what the change does to the architecture, before and after", async () => {
    const node = (element: string, x: number) => ({
      element,
      parent: null,
      title: element.toUpperCase(),
      kind: "system",
      technology: null,
      x,
      y: 0,
      width: 100,
      height: 50,
    });
    const view = (nodes: ReturnType<typeof node>[], edges: ModelView["edges"]): ModelView => ({
      id: "index",
      title: "Landscape",
      width: 400,
      height: 50,
      nodes,
      edges,
    });
    const edge = (source: string, target: string) => ({
      source,
      target,
      label: null,
      relations: [`${source} -> ${target}`],
      points: [
        [100, 25],
        [150, 25],
        [150, 25],
        [200, 25],
      ] as [number, number][],
    });
    answers["GET /tickets/t1/changes"] = () => [
      200,
      changes({
        architecture: {
          elements: [
            { id: "pay", change: "added", kind: "system", title: "Payments", fields: [] },
            {
              id: "shop",
              change: "changed",
              kind: "system",
              title: "Shop",
              fields: [{ field: "technology", before: null, after: "Node" }],
            },
            { id: "old", change: "removed", kind: "system", title: "Old", fields: [] },
          ],
          relations: [
            {
              id: "shop -> pay",
              change: "added",
              source: "shop",
              target: "pay",
              title: null,
              fields: [],
            },
          ],
          views: [
            {
              id: "index",
              title: "Landscape",
              before: { ...view([node("shop", 0), node("old", 200)], []), layout: "manual" },
              after: {
                ...view([node("shop", 0), node("pay", 200)], [edge("shop", "pay")]),
                layout: "outdated",
              },
            },
          ],
          errors: ["model.c4:3: Could not resolve reference"],
          breaches: [
            {
              rule: "shop -> kind:payment",
              because: "payments go through the queue",
              relation: "shop -> pay",
              title: null,
              before: false,
            },
            {
              rule: "** -> #legacy",
              because: "it is being retired",
              relation: "shop -> old",
              title: "reads",
              before: true,
            },
          ],
        },
      }),
    ];
    open("/tickets/t1/review");
    const section = await screen.findByRole("region", { name: "Architecture" });
    expect(within(section).getByText("2 added, 1 changed, 1 removed")).toBeTruthy();
    expect(within(section).getByText("technology: none → Node")).toBeTruthy();
    expect(within(section).getByText("model.c4:3: Could not resolve reference")).toBeTruthy();
    expect(within(section).getByText("Before, as arranged by hand")).toBeTruthy();
    const alerts = within(section).getAllByRole("alert");
    expect(alerts.map((alert) => alert.textContent)).toContainEqual(
      expect.stringContaining(
        "rules forbid:shop -> pay: not shop -> kind:payment, because payments go through the queue",
      ),
    );
    expect(alerts.some((alert) => alert.textContent?.includes("shop -> old"))).toBe(false);
    expect(within(section).getByText(/already had/).parentElement?.textContent).toContain(
      "shop -> old (reads): not ** -> #legacy, because it is being retired",
    );
    expect(
      within(section).getByText(/After: laid out automatically, because the layout/),
    ).toBeTruthy();
    const marks = (name: string) =>
      [...within(section).getByRole("img", { name }).querySelectorAll("[data-change]")].map(
        (element) =>
          `${element.querySelector("title")?.textContent ?? "edge"} ${element.getAttribute("data-change")}`,
      );
    // Before shows what is gone, after what is new or changed.
    expect(marks("Landscape, before")).toEqual(["OLD (system): removed removed"]);
    expect(marks("Landscape, after")).toEqual([
      "SHOP (system): changed changed",
      "PAY (system): added added",
      "edge added",
    ]);
  });

  it("lists the pull requests in other repositories that go together with it", async () => {
    answers["GET /tickets/t1/changes"] = () => [
      200,
      changes({
        related: [
          {
            name: "lib",
            url: "https://example.com/lib/pull/3",
            files: [
              {
                path: "src/lib.ts",
                from: null,
                added: 4,
                deleted: 1,
                removed: false,
                risks: [{ level: "high", text: "touches login" }],
                notes: [],
                binary: false,
                quiet: null,
                hunks: [
                  { title: "", lines: [{ kind: "added", new: 1, text: "export const v = 2;" }] },
                ],
                cut: 0,
              },
            ],
            since: null,
          },
        ],
        review: {
          approved: true,
          feedback: [{ author: "agent", path: "lib:src/lib.ts", body: "Bump the major version." }],
          criteria: [],
        },
      }),
    ];
    open("/tickets/t1/review");
    const section = await screen.findByRole("region", { name: "Goes together with" });
    expect(
      within(section).getByRole("link", { name: "https://example.com/lib/pull/3" }),
    ).toBeTruthy();
    expect(
      screen.getByText("3 files, +905 −3 in 2 repositories; 1 most likely not worth a look"),
    ).toBeTruthy();
    const lib = within(section).getByRole("region", { name: "lib" });
    expect(lib.textContent).toContain("1 file, +4 −1");
    expect(lib.textContent).toContain("lib:src/lib.ts");
    expect(lib.textContent).toContain("export const v = 2;");
    expect(lib.textContent).toContain("touches login");
    // The agent review's remark on it is shown at the file, not among the others.
    expect(lib.textContent).toContain("Bump the major version.");
    expect(screen.getAllByText("Bump the major version.")).toHaveLength(1);
  });

  it("shows what is new in the other repositories since an earlier run, too", async () => {
    answers["GET /tickets/t1/changes"] = () => [
      200,
      changes({
        since: OLD,
        related: [
          { name: "lib", url: "https://example.com/lib/pull/3", files: [], since: "abc" },
          {
            name: "api",
            url: "https://example.com/api/pull/4",
            files: [
              { ...base, path: "openapi.yaml", added: 2, deleted: 0, quiet: null, hunks: [] },
            ],
            since: null,
          },
        ],
      }),
    ];
    open("/tickets/t1/review");
    const section = await screen.findByRole("region", { name: "Goes together with" });
    expect(within(section).getByRole("region", { name: "lib" }).textContent).toContain(
      "nothing new since then",
    );
    expect(within(section).getByRole("region", { name: "api" }).textContent).toContain(
      "all of it, as it was not there then: 1 file, +2 −0",
    );
  });

  it("shows the videos and pictures the tests recorded", async () => {
    const RUN = "00000000-0000-4000-8000-000000000042";
    answers["GET /tickets/t1/changes"] = () => [
      200,
      changes({
        recordings: [
          {
            run: RUN,
            stage: "e2e",
            attempt: 2,
            failed: true,
            at: AT,
            files: [
              { path: "test-results/cart/video.webm", bytes: 204_800, type: "video/webm" },
              { path: "test-results/cart/a b.png", bytes: 2048, type: "image/png" },
            ],
          },
        ],
      }),
    ];
    open("/tickets/t1/review");
    const section = await screen.findByRole("region", { name: "Recordings" });
    const run = within(section).getByRole("region", { name: "e2e #2" });
    expect(run.textContent).toContain("failed, these show how");
    expect(run.querySelector("video")?.getAttribute("src")).toBe(
      `/api/v1/tickets/t1/recordings/${RUN}/test-results/cart/video.webm`,
    );
    expect(within(run).getByRole("img").getAttribute("src")).toBe(
      `/api/v1/tickets/t1/recordings/${RUN}/test-results/cart/a%20b.png`,
    );
    expect(run.textContent).toContain("test-results/cart/video.webm · 200 KB");
  });

  it("shows which tests check each criterion of a verification", async () => {
    answers["GET /tickets/t1/changes"] = () => [
      200,
      changes({
        review: {
          approved: true,
          feedback: [],
          verification: true,
          criteria: [
            {
              text: "Users can sign in",
              met: "yes",
              evidence: "Tried it.",
              tests: ["src/login.test.ts: signs in"],
            },
            { text: "Errors are friendly", met: "yes", evidence: "Read it." },
          ],
        },
      }),
    ];
    open("/tickets/t1/review");
    expect(await screen.findByText("src/login.test.ts: signs in")).toBeTruthy();
    expect(screen.getByText("No test checks it.")).toBeTruthy();
  });

  it("shows what matters, and sends comments on lines with the decision", async () => {
    let sent: unknown;
    answers["POST /tickets/t1/decision"] = ({ body }) => {
      sent = body;
      return [200, detail()];
    };
    open("/tickets/t1/review");
    const user = userEvent.setup();
    expect(await screen.findByText("This touches login.")).toBeTruthy();
    expect(screen.getByText("new⟨U+202E⟩")).toBeTruthy();
    expect(screen.getByText("Odd name.")).toBeTruthy();
    expect(screen.getByText("In general fine.")).toBeTruthy();
    expect(screen.getByText("Not done")).toBeTruthy();
    // Collapsed, but said why, and one click away.
    expect(screen.getByText("Lock file")).toBeTruthy();
    expect(screen.queryByText("dependency")).toBeNull();
    await user.click(screen.getByRole("button", { name: "yarn.lock" }));
    expect(screen.getByText("dependency")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Comment on line 5" }));
    await user.type(screen.getByLabelText("Comment on line 5", { selector: "textarea" }), "Why?");
    await user.click(screen.getByRole("button", { name: "Add comment" }));
    // It survives a reload.
    cleanup();
    open("/tickets/t1/review");
    expect(await screen.findByText("Why?")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Approve…" }));
    expect(screen.getByText(/Nobody will get your 1 comment/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Request changes…" }));
    await user.click(screen.getByRole("button", { name: "Request changes" }));
    await waitFor(() => expect(sent).toBeDefined());
    expect(sent).toEqual({
      stage: "implementation",
      attempt: 2,
      decision: "rejected",
      comment: "",
      comments: [{ path: "src/login.ts", line: 5, body: "Why?" }],
    });
    await waitFor(() => expect(sessionStorage.length).toBe(0));
  });

  it("shows only what is new since an earlier run", async () => {
    const asked: (string | null)[] = [];
    answers["GET /tickets/t1/changes"] = ({ url }) => {
      const since = url.searchParams.get("since");
      asked.push(since);
      return [200, changes(since ? { since, files: [] } : {})];
    };
    open("/tickets/t1/review");
    await userEvent.setup().selectOptions(await screen.findByLabelText("Show"), OLD);
    expect(await screen.findByText("Nothing has changed.")).toBeTruthy();
    expect(asked).toEqual([null, OLD]);
  });

  it("does not let one decide on work that came in meanwhile, nor viewers at all", async () => {
    const newer = "c".repeat(40);
    let sha = SHA;
    answers["GET /tickets/t1"] = () => [200, detail({ ...atGate, change: change(newer) })];
    answers["GET /tickets/t1/changes"] = () => [200, changes({ sha })];
    open("/tickets/t1/review");
    expect(await screen.findByText(/There is newer work/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment on line 5" })).toBeNull();

    cleanup();
    sha = newer;
    answers["GET /session"] = () => [200, { ...USER, role: "viewer" }];
    const forViewer = { ...atGate, change: change(newer), may: { decide: false, answer: false } };
    answers["GET /tickets/t1"] = () => [200, detail(forViewer)];
    open("/tickets/t1/review");
    expect(await screen.findByText("This touches login.")).toBeTruthy();
    expect(screen.queryByText(/There is newer work/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment on file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
  });
});

describe("an agent of the company's own image", () => {
  it("is added with its image, command and providers, and shown with them", async () => {
    const image = `registry.example.com/agents/aider@sha256:${"e".repeat(64)}`;
    const agents = [
      {
        name: "developer",
        plugin: "claude-code",
        custom: null,
        credential: "api-key",
        maxBudgetUsd: null,
        otherModels: null,
        model: null,
        maxRuns: null,
        instructions: null,
        mcp: [],
        skills: [],
        settings: [],
        projects: ["shop"],
      },
      {
        name: "aider",
        plugin: "custom",
        custom: { image, command: [], providers: ["openai"] },
        credential: null,
        maxBudgetUsd: null,
        otherModels: null,
        model: null,
        maxRuns: null,
        instructions: null,
        mcp: [],
        skills: [],
        settings: [],
        projects: [],
      },
    ];
    answers["GET /agents"] = () => [
      200,
      {
        agents,
        plugins: ["claude-code", "opencode", "codex", "gemini-cli", "custom"],
        missingImages: [],
        versions: { "claude-code": "2.1.341" },
        changeable: true,
        source: "store",
      },
    ];
    answers["GET /setup/model"] = () => [200, MODEL_ACCESS];
    const sent: unknown[] = [];
    answers["PUT /agents/agent"] = ({ body }) => {
      sent.push(body);
      return [200, { version: 3, restart: true }];
    };
    open("/agents");
    const user = userEvent.setup();
    const aider = await screen.findByRole("region", { name: "aider" });
    expect(aider.textContent).toContain("Agent harnessYour own image");
    expect(aider.textContent).toContain(`Image${image}`);
    expect(aider.textContent).toContain("Startsnightmill-agent");
    expect(aider.textContent).toContain("Models ofopenai");

    await user.click(screen.getByRole("button", { name: /Add an agent/ }));
    await user.click(screen.getByRole("button", { name: /^Your own image/ }));
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("agent");
    expect(screen.getByRole("link", { name: "the agent contract" }).getAttribute("href")).toContain(
      "custom-agents.html",
    );
    // Without the providers it speaks, it cannot run anything.
    await user.type(screen.getByLabelText("Image"), image);
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Choose the providers");
    await user.type(screen.getByLabelText("Command"), "aider-agent  --quiet");
    await user.click(await screen.findByLabelText("openai"));
    await user.type(screen.getByLabelText("Others"), "ollama");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/agent added/);
    expect(sent).toEqual([
      expect.objectContaining({
        plugin: "custom",
        image,
        command: ["aider-agent", "--quiet"],
        providers: ["openai", "ollama"],
      }),
    ]);
  });
});

describe("the logins of private image registries", () => {
  it("are sealed in the browser for the runner, and shown without the password", async () => {
    const runner = await SealingKey.fromPem((await newSealingKey()).privateKey);
    const image = `registry.example.com/agents/ours@sha256:${"e".repeat(64)}`;
    answers["GET /agents"] = () => [
      200,
      {
        agents: [
          {
            name: "ours",
            plugin: "custom",
            custom: { image, command: [], providers: ["openai"] },
            credential: null,
            maxBudgetUsd: null,
            otherModels: null,
            model: null,
            maxRuns: null,
            instructions: null,
            mcp: [],
            skills: [],
            settings: [],
            projects: [],
          },
        ],
        plugins: ["claude-code", "custom"],
        missingImages: [],
        versions: {},
        changeable: true,
        source: "store",
      },
    ];
    let images = [{ registry: "ghcr.io", username: "bot", agents: [] as string[] }];
    answers["GET /registries"] = () => [
      200,
      { images, sealingKey: runner.publicKey, changeable: true, source: "store" },
    ];
    const sent: { username: string; password: unknown }[] = [];
    answers["PUT /registries/images/registry.example.com"] = ({ body }) => {
      sent.push(body as (typeof sent)[number]);
      images = [
        ...images,
        { registry: "registry.example.com", username: "robot", agents: ["ours"] },
      ];
      return [200, { version: 2, restart: true }];
    };
    open("/registries");
    const user = userEvent.setup();
    // A tab of Agents.
    expect((await screen.findByRole("navigation", { name: "Agents" })).textContent).toBe(
      "AgentsRegistries",
    );
    const ghcr = await screen.findByRole("region", { name: "ghcr.io" });
    expect(ghcr.textContent).toContain("Asbot");
    expect(ghcr.textContent).toContain("Forno agent yet");

    await user.click(screen.getByRole("button", { name: /Add a login/ }));
    // The registry of the company's own agent is offered first.
    expect(screen.getByLabelText<HTMLInputElement>("Registry").value).toBe("registry.example.com");
    await user.type(screen.getByLabelText("User"), "robot");
    await user.type(screen.getByLabelText("Password or token"), "s3cret");
    await user.click(screen.getByRole("button", { name: "Save login" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "The login to registry.example.com is saved.",
    );
    // What left the browser is sealed: only the runner opens it, for that registry and user.
    expect(JSON.stringify(sent)).not.toContain("s3cret");
    expect(sent[0]?.username).toBe("robot");
    expect(
      await runner.open("registry login registry.example.com for robot", sent[0]?.password),
    ).toBe("s3cret");
    expect(
      (await screen.findByRole("region", { name: "registry.example.com" })).textContent,
    ).toContain("Forours");
  });

  it("and package registries, their credential sealed for the egress proxy and its address", async () => {
    const proxy = await SealingKey.fromPem((await newSealingKey()).privateKey);
    answers["GET /agents"] = () => [
      200,
      {
        agents: [],
        plugins: ["claude-code"],
        missingImages: [],
        versions: {},
        changeable: true,
        source: "store",
      },
    ];
    let registries: unknown[] = [{ name: "files", source: "file", grantedTo: ["every project"] }];
    answers["GET /registries"] = () => [
      200,
      {
        images: [],
        sealingKey: "runner",
        changeable: true,
        source: "store",
        packages: { sealingKey: proxy.publicKey, changeable: true, registries },
      },
    ];
    const sent: { url: string; credential: unknown; sealed?: unknown }[] = [];
    answers["PUT /registries/packages/npm-internal"] = ({ body }) => {
      sent.push(body as (typeof sent)[number]);
      registries = [
        ...registries,
        {
          name: "npm-internal",
          source: "web",
          url: "https://npm.acme.test/",
          credential: "basic",
          grantedTo: [],
        },
      ];
      return [204, undefined];
    };
    open("/registries");
    const user = userEvent.setup();
    const files = await screen.findByRole("region", { name: "files" });
    expect(files.textContent).toContain("Atset in egress.json");
    expect(files.textContent).toContain("Forevery project");
    // The file's are changed in the file.
    expect(within(files).queryByRole("button", { name: "Remove" })).toBeNull();

    await user.click(screen.getByRole("button", { name: /Add a package registry/ }));
    await user.type(screen.getByLabelText("Name"), "npm-internal");
    await user.type(screen.getByLabelText("Address"), "https://npm.acme.test/");
    await user.selectOptions(screen.getByLabelText("Login"), "basic");
    await user.type(screen.getByLabelText("User"), "ci");
    await user.type(screen.getByLabelText("Password"), "s3cret");
    await user.click(screen.getByRole("button", { name: "Save registry" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "The package registry npm-internal is saved.",
    );
    expect(JSON.stringify(sent)).not.toContain("s3cret");
    expect(sent[0]).toMatchObject({ url: "https://npm.acme.test/", credential: "basic" });
    // Only the proxy opens it, and only for that address.
    expect(
      await proxy.open("registry_npm_internal_token for https://npm.acme.test/", sent[0]?.sealed),
    ).toBe("ci:s3cret");
    await expect(
      proxy.open("registry_npm_internal_token for https://evil.test/", sent[0]?.sealed),
    ).rejects.toThrow();
    const added = await screen.findByRole("region", { name: "npm-internal" });
    expect(added.textContent).toContain("Loginuser and password (Basic)");
    expect(added.textContent).toContain("Forno project yet");
  });
});
