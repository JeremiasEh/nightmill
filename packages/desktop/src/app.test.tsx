import type { TicketView } from "@nightmill/server/api";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Snapshot } from "./native.js";

/** What the native side answers, by command; the tests change it as they go. */
let handlers: Record<string, (args: Record<string, unknown>) => unknown>;
const calls: { command: string; args: Record<string, unknown> }[] = [];
const listeners = new Map<string, (event: { payload: unknown }) => void>();
const chosen = vi.fn<() => Promise<string | null>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    const handler = handlers[command];
    if (!handler) throw new Error(`no handler for ${command}`);
    return handler(args);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: () => chosen() }));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: async () => false,
  enable: async () => {},
  disable: async () => {},
}));

const { App } = await import("./app.js");

const URL = "https://nightmill.example.com";
const AT = "2026-12-26T10:00:00.000Z";

const ticket = (fields: Partial<TicketView>): TicketView => ({
  id: "t1",
  project: "shop",
  externalId: "SHOP-12",
  url: null,
  title: "Add a cart",
  status: "waiting",
  stage: "implementation",
  environment: null,
  phase: "gate",
  attempt: 1,
  reason: null,
  change: null,
  risk: { level: "low", reasons: [] },
  replay: null,
  questions: null,
  summary: "Adds a cart to the shop.",
  since: AT,
  costMicroUsd: 0,
  createdAt: AT,
  updatedAt: AT,
  may: { decide: true, answer: true },
  ...fields,
});

const snapshot = (fields: Partial<Snapshot> = {}): Snapshot => ({
  instance: URL,
  waiting: [],
  taken: [],
  running: [],
  stops: [],
  error: null,
  at: 1,
  ...fields,
});

const appState = (fields: Partial<AppState> = {}): AppState => ({
  version: "0.8.0",
  current: URL,
  instances: [{ url: URL, email: "jo@example.com" }],
  settings: {
    notifications: true,
    editor: "vscode",
    webInBrowser: false,
    checkUpdates: false,
    pollSeconds: 30,
    checkouts: {},
  },
  snapshot: snapshot(),
  ...fields,
});

/** Answers of nightmill to the panel's requests, by `METHOD path`. */
let answers: Record<string, (body: unknown) => [number, unknown]>;
const sent = (command: string) => calls.filter((call) => call.command === command);

beforeEach(() => {
  calls.length = 0;
  listeners.clear();
  chosen.mockReset();
  answers = {
    "GET /session": () => [200, { user: { email: "jo@example.com" }, role: "reviewer", roles: [] }],
    "GET /costs?period=month": () => [
      200,
      {
        costs: [{ project: "shop", stage: "x", model: null, runs: 1, costMicroUsd: 4_200_000 }],
        budgets: [
          { scope: "all projects", budgets: [{ period: "month", limitMicroUsd: 500_000_000 }] },
        ],
      },
    ],
    "GET /projects": () => [200, { projects: [{ slug: "shop" }] }],
  };
  handlers = {
    state: () => appState(),
    refresh: () => undefined,
    hold_panel: () => undefined,
    open_web: () => undefined,
    request: ({ method, path, body }) => {
      const answer = answers[`${method} ${path}`];
      if (!answer) return { status: 404, body: { error: `nothing at ${method} ${path}` } };
      const [status, json] = answer(body);
      return { status, body: json };
    },
  };
});
afterEach(cleanup);

describe("the menu bar panel", () => {
  it("connects to a nightmill with a code confirmed in its window, which stays signed in", async () => {
    let signedIn = false;
    handlers.state = () => (signedIn ? appState() : appState({ current: null, instances: [] }));
    let confirm: () => void = () => {};
    handlers.sign_in_start = ({ url }) => ({
      id: "l1",
      url,
      code: "WXYZ-1234",
      confirm: `${URL}/cli-login?code=WXYZ-1234`,
      expiresIn: 600,
      inApp: true,
    });
    handlers.sign_in_show = () => true;
    handlers.sign_in_finish = () =>
      new Promise((resolve) => {
        confirm = () => {
          signedIn = true;
          resolve({ url: URL, email: "jo@example.com" });
        };
      });
    render(<App />);
    const user = userEvent.setup();
    await user.type(
      await screen.findByLabelText("Address of your nightmill"),
      "nightmill.example.com",
    );
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const waiting = (await screen.findByRole("status")).textContent;
    expect(waiting).toContain("WXYZ-1234");
    expect(waiting).toContain("in the nightmill window");
    expect(sent("sign_in_start")[0]?.args).toEqual({ url: "nightmill.example.com" });
    // Shown again where it was, not in the browser.
    await user.click(screen.getByRole("button", { name: "Open the page again" }));
    expect(sent("sign_in_show")[0]?.args).toEqual({ confirm: `${URL}/cli-login?code=WXYZ-1234` });
    expect(sent("open_link")).toEqual([]);
    act(() => confirm());
    expect(await screen.findByText("Nothing waits for you.")).toBeTruthy();
    expect(screen.getByText("nightmill.example.com")).toBeTruthy();
  });

  it("says why signing in failed", async () => {
    handlers.state = () => appState({ current: null, instances: [] });
    handlers.sign_in_start = () => {
      throw "http://nightmill.example.com is not https: the token would travel readable";
    };
    render(<App />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Address of your nightmill"), "http://x");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("not https");
  });

  it("says when a ticket only waits for its pull request to be merged", async () => {
    handlers.state = () =>
      appState({ snapshot: snapshot({ waiting: [ticket({ phase: "merge" })] }) });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Waiting for you" });
    expect(list.textContent).toContain("Ready to merge");
    expect(within(list).queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("approves from the panel, after asking once more", async () => {
    let decided: unknown;
    answers["POST /tickets/t1/decision"] = (body) => {
      decided = body;
      return [200, ticket({ phase: "merging" })];
    };
    handlers.state = () => appState({ snapshot: snapshot({ waiting: [ticket({})] }) });
    render(<App />);
    const user = userEvent.setup();
    const list = await screen.findByRole("region", { name: "Waiting for you" });
    expect(list.textContent).toContain("Waiting for you (1)");
    expect(list.textContent).toContain("shop · SHOP-12");
    expect(list.textContent).toContain("Ready for your review · implementation");
    await user.click(within(list).getByRole("button", { name: "Approve" }));
    expect(decided).toBeUndefined();
    await user.click(within(list).getByRole("button", { name: "Yes, approve" }));
    expect((await within(list).findByRole("status")).textContent).toBe("Approved.");
    expect(decided).toEqual({ stage: "implementation", attempt: 1, decision: "approved" });
    // The review is in the web interface.
    await user.click(within(list).getByRole("button", { name: "Review" }));
    expect(sent("open_web").at(-1)?.args).toEqual({ path: "/tickets/t1/review" });
  });

  it("sends a change back with what should change, and shows nightmill's refusal", async () => {
    answers["POST /tickets/t1/decision"] = () => [409, { error: "the ticket moved on" }];
    handlers.state = () => appState({ snapshot: snapshot({ waiting: [ticket({})] }) });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Request changes…" }));
    const send = screen.getByRole("button", { name: "Send back" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(screen.getByLabelText("What should change"), "Keep the old checkout");
    await user.click(send);
    expect((await screen.findByRole("alert")).textContent).toBe("the ticket moved on");
    const body = sent("request").find((call) => call.args.method === "POST")?.args.body;
    expect(body).toEqual({
      stage: "implementation",
      attempt: 1,
      decision: "rejected",
      comment: "Keep the old checkout",
    });
  });

  it("answers an agent's questions with its suggestions or own words", async () => {
    let given: unknown;
    answers["POST /tickets/t1/answers"] = (body) => {
      given = body;
      return [200, ticket({ phase: "running" })];
    };
    const asked = ticket({
      phase: "question",
      questions: [
        { question: "Which currency?", options: ["EUR", "USD"] },
        { question: "Free shipping?", options: [], assumption: "no" },
      ],
    });
    handlers.state = () => appState({ snapshot: snapshot({ waiting: [asked] }) });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Answer…" }));
    await user.click(screen.getByRole("button", { name: "EUR" }));
    await user.type(screen.getByLabelText("Answer: Free shipping?"), "From 50 EUR");
    await user.click(screen.getByRole("button", { name: "Send answers" }));
    expect((await screen.findByRole("status")).textContent).toBe("Answered.");
    expect(given).toEqual({ stage: "implementation", attempt: 1, answers: ["EUR", "From 50 EUR"] });
  });

  it("takes over into a checkout chosen the first time, and gives back", async () => {
    let checkouts: Record<string, string> = {};
    let waiting = [ticket({})];
    let taken: TicketView[] = [];
    handlers.state = () =>
      appState({
        settings: { ...appState().settings, checkouts },
        snapshot: snapshot({ waiting, taken }),
      });
    handlers.set_checkout = ({ project, folder }) => {
      checkouts = { [`${URL} ${project}`]: folder as string };
      return { ...appState().settings, checkouts };
    };
    handlers.take_over = ({ ticket: id }) => {
      expect(id).toBe("t1");
      return { branch: "nightmill/shop-12", folder: "/Users/jo/shop", ticket: ticket({}) };
    };
    chosen.mockResolvedValue("/Users/jo/shop");
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Take over" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "Yours: /Users/jo/shop is on nightmill/shop-12.",
    );
    expect(sent("set_checkout")[0]?.args).toEqual({ project: "shop", folder: "/Users/jo/shop" });
    // The panel stays open while the folder is chosen.
    expect(sent("hold_panel").map((call) => call.args.hold)).toEqual([true, false]);

    // The next answer of nightmill has it as taken over.
    waiting = [];
    taken = [ticket({ phase: "taken" })];
    let given = "";
    handlers.give_back = ({ message }) => {
      given = message as string;
      return ticket({ phase: "running" });
    };
    handlers.open_checkout = () => undefined;
    act(() => listeners.get("snapshot")?.({ payload: snapshot({ waiting, taken }) }));
    const section = await screen.findByRole("region", { name: "Taken over" });
    await user.click(within(section).getByRole("button", { name: "Give back…" }));
    await user.type(within(section).getByLabelText("What you did, and what is left"), "Fixed it");
    await user.click(within(section).getByRole("button", { name: "Give back" }));
    expect((await within(section).findByRole("status")).textContent).toContain("Given back");
    expect(given).toBe("Fixed it");
  });

  it("does not take over when no checkout is chosen", async () => {
    handlers.state = () => appState({ snapshot: snapshot({ waiting: [ticket({})] }) });
    chosen.mockResolvedValue(null);
    render(<App />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Take over" }));
    await waitFor(() => expect(sent("hold_panel")).toHaveLength(2));
    expect(sent("take_over")).toEqual([]);
  });

  it("shows emergency stops, and lets administrators stop and resume", async () => {
    answers["GET /session"] = () => [200, { user: { email: "jo@example.com" }, role: "admin" }];
    let stopped: unknown;
    answers["PUT /stops"] = (body) => {
      stopped = body;
      return [200, { stopped: 2 }];
    };
    answers["DELETE /stops?scope=project&name=shop"] = () => [200, { resumed: true }];
    handlers.state = () =>
      appState({
        snapshot: snapshot({
          stops: [
            { scope: "project", name: "shop", reason: "bad deploy", by: "ann@example.com", at: AT },
          ],
        }),
      });
    render(<App />);
    const user = userEvent.setup();
    const banner = await screen.findByText(/shop is stopped/);
    expect(banner.closest("[role=alert]")?.textContent).toContain("bad deploy");
    await user.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(sent("request").some((call) => call.args.method === "DELETE")).toBe(true),
    );
    await user.click(screen.getByRole("button", { name: "Emergency stop…" }));
    await user.type(screen.getByLabelText(/Stop every run/), "runaway costs");
    await user.click(screen.getByRole("button", { name: "Stop everything" }));
    await waitFor(() => expect(stopped).toEqual({ scope: "instance", reason: "runaway costs" }));
  });

  it("hides the emergency stop from those who may not use it, and shows the month's costs", async () => {
    render(<App />);
    expect(await screen.findByText("This month: $4.20 of $500.00")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Emergency stop…" })).toBeNull();
  });

  it("follows nightmill's answers as they come, and says when it cannot reach it", async () => {
    render(<App />);
    await screen.findByText("Nothing waits for you.");
    act(() =>
      listeners.get("snapshot")?.({
        payload: snapshot({
          waiting: [ticket({}), ticket({ id: "t2", externalId: "SHOP-13", title: "Fix tax" })],
          running: [ticket({ id: "t3", status: "running", phase: "running", title: "Write docs" })],
        }),
      }),
    );
    expect((await screen.findByRole("region", { name: "Waiting for you" })).textContent).toContain(
      "(2)",
    );
    expect(screen.getByRole("region", { name: "Running" }).textContent).toContain("Write docs");
    act(() =>
      listeners.get("snapshot")?.({
        payload: snapshot({ error: "cannot reach it: no connection" }),
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain("no connection");
  });
});

describe("updates", () => {
  const checking = () => appState({ settings: { ...appState().settings, checkUpdates: true } });

  it("installs a signed update and restarts, or says why it cannot", async () => {
    handlers.state = checking;
    handlers.check_update = () => ({
      version: "0.9.0",
      url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.9.0",
      installable: true,
    });
    let tries = 0;
    handlers.install_update = () => {
      tries += 1;
      throw "cannot install the update: permission denied";
    };
    handlers.open_link = () => undefined;
    render(<App />);
    const user = userEvent.setup();
    expect(await screen.findByText(/nightmill app 0.9.0 is out/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Install and restart" }));
    expect((await screen.findByRole("alert")).textContent).toContain("permission denied");
    expect(tries).toBe(1);
    // The release is still there to download by hand.
    await user.click(screen.getByRole("button", { name: "What is new" }));
    expect(sent("open_link")[0]?.args).toEqual({
      url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.9.0",
    });
  });

  it("only links to a release the app cannot install itself", async () => {
    handlers.state = checking;
    handlers.check_update = () => ({
      version: "0.9.0",
      url: "https://github.com/JeremiasEh/nightmill/releases/tag/v0.9.0",
      installable: false,
    });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Download it" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
  });
});

describe("the settings", () => {
  it("saves what is changed, remembers checkouts, and signs out", async () => {
    let settings = appState().settings;
    handlers.state = () => appState({ settings });
    handlers.save_settings = ({ settings: next }) => {
      settings = next as typeof settings;
      return settings;
    };
    handlers.set_checkout = ({ project, folder }) => {
      settings = { ...settings, checkouts: { [`${URL} ${project}`]: folder as string } };
      return settings;
    };
    handlers.sign_out = () => undefined;
    chosen.mockResolvedValue("/Users/jo/shop");
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    await user.click(screen.getByLabelText("Notify me when something waits for me"));
    await waitFor(() => expect(settings.notifications).toBe(false));
    await user.selectOptions(screen.getByLabelText("Open checkouts in"), "cursor");
    await waitFor(() => expect(settings.editor).toBe("cursor"));
    await user.selectOptions(screen.getByLabelText("Open checkouts in"), "other");
    await user.type(screen.getByLabelText("Name of the app"), "Sublime Text");
    await user.click(screen.getByRole("button", { name: "Use" }));
    await waitFor(() => expect(settings.editor).toBe("Sublime Text"));
    await user.click(await screen.findByRole("button", { name: "Choose the checkout of shop" }));
    expect(await screen.findByText("/Users/jo/shop")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(sent("sign_out")[0]?.args).toEqual({ url: URL }));
  });
});
