import { createHmac } from "node:crypto";
import { type FactoryConfig, type Gate, gatePrincipals, type TicketState } from "@nightmill/core";
import type { Logger, Secret } from "@nightmill/sdk";

/** What makes a ticket wait for a person. */
export type WaitingFor = "gate" | "question" | "blocked";
export const WAITING_FOR: readonly WaitingFor[] = ["gate", "question", "blocked"];

/** A place nightmill tells when a ticket waits for a person, as `notifications.<name>` sets it. */
export interface Channel {
  name: string;
  kind: "slack" | "teams" | "webhook";
  /** Only these projects; empty: all. */
  projects: readonly string[];
  /** Only these reasons to wait, `budget` for budget alerts, `autonomy` when a project's is tightened. */
  events: readonly (WaitingFor | "budget" | "autonomy")[];
}

/** A budget that reached one of its alerts. */
export interface BudgetAlert {
  /** Such as `shop`, `group web` or `all projects`. */
  scope: string;
  /** The projects whose spending counts; null: all of them. */
  projects: readonly string[] | null;
  period: "day" | "month";
  /** The alert, in percent of the limit. */
  percent: number;
  spentUsd: number;
  limitUsd: number;
  /** The Costs page, if the instance knows its address. */
  link: string | null;
}

/** The line a chat shows for a budget alert. */
export function budgetText(alert: BudgetAlert): string {
  const when = alert.period === "day" ? "today" : "this month";
  const amounts = `$${alert.spentUsd.toFixed(2)} of $${alert.limitUsd.toFixed(2)}`;
  const whose = alert.scope === "all projects" ? "All projects have" : `${alert.scope} has`;
  return alert.percent >= 100
    ? `${whose} used up the budget for ${when} (${amounts}): no new runs start until the next ${alert.period} begins (UTC) or the limit is raised.`
    : `${whose} used ${alert.percent}% of the budget for ${when} (${amounts}).`;
}

/** A ticket, or a project's day, that cost far more than usual. */
export interface UnusualCost {
  project: string;
  /** The ticket; null: the project's day so far (UTC). */
  ticket: { id: string; externalId: string; title: string } | null;
  costUsd: number;
  /** What a done ticket of the project, or a day of the 28 before, usually costs: the median. */
  usualUsd: number;
  /** The ticket's page, or the Costs page, if the instance knows its address. */
  link: string | null;
}

/** The line a chat shows for unusual costs. */
export function unusualText(alert: UnusualCost): string {
  const times = (alert.costUsd / alert.usualUsd).toFixed(1);
  const cost = `$${alert.costUsd.toFixed(2)}`;
  const usual = `$${alert.usualUsd.toFixed(2)}`;
  return alert.ticket === null
    ? `${alert.project} spent ${cost} today, ${times} times a usual day (${usual}).`
    : `${alert.project}: ticket ${alert.ticket.externalId} "${alert.ticket.title}" has cost ${cost}, ${times} times what its tickets usually cost (${usual}).`;
}

/** A ticket that reached a `notify` stage, as its message tells it. */
export interface StageReached {
  project: string;
  ticket: { id: string; externalId: string; title: string; url: string | null };
  stage: string;
  /** What the stage says, as `factory.yaml` has it; null: only where the ticket is. */
  message: string | null;
  link: string | null;
}

/** The line a chat shows for a `notify` stage. */
export function stageText(reached: StageReached): string {
  const where = `${reached.project} ${reached.ticket.externalId} "${reached.ticket.title}" reached ${reached.stage}`;
  return reached.message === null ? `${where}.` : `${where}: ${reached.message}`;
}

/** One ticket that waits, as a message tells it. */
export interface Waiting {
  project: string;
  ticket: { id: string; externalId: string; title: string; url: string | null };
  for: WaitingFor;
  stage: string | null;
  /** One line: what it waits for. */
  text: string;
  /** Who may decide, as `factory.yaml` names them; empty: anyone the project's roles allow. */
  approvers: string[];
  /** The ticket's page in nightmill, if the instance knows its address. */
  link: string | null;
}

/** What a ticket waits for, or undefined if it does not wait for a person. */
export function waitingOf(
  config: FactoryConfig,
  state: TicketState,
): { for: WaitingFor; text: string; approvers: string[] } | undefined {
  if (state.status !== "waiting" || state.held) return undefined;
  const stage = config.stages.find(({ name }) => name === state.stage);
  if (state.phase === "gate") {
    let gate: Gate | undefined = stage && "gate" in stage ? stage.gate : undefined;
    if (stage?.kind === "deploy" && state.environment !== undefined) {
      gate = stage.environments.find(({ name }) => name === state.environment)?.gate ?? gate;
    }
    const where =
      state.environment === undefined
        ? `\`${state.stage}\``
        : `\`${state.stage}\` → ${state.environment}`;
    const risk = state.risk === undefined ? "" : ` (${state.risk.level} risk)`;
    return {
      for: "gate",
      text: `waits for a decision at ${where}${risk}`,
      approvers: gate === undefined ? [] : gatePrincipals(config, gate, state.risk),
    };
  }
  if (state.phase === "merge") {
    // Its stages passed: what is left is a merge in the repository, as for a gate's decision.
    return { for: "gate", text: "is ready to merge: all its stages passed", approvers: [] };
  }
  if (state.phase === "question") {
    const count = state.questions?.length ?? 0;
    return {
      for: "question",
      text: `the agent of \`${state.stage}\` asks ${count === 1 ? "a question" : `${count} questions`}`,
      approvers: [],
    };
  }
  if (state.phase === "blocked") {
    // Only the first line: the rest may be a run's output, which is not for a chat.
    const why = (state.reason ?? "it cannot go on by itself").split("\n")[0]?.slice(0, 300) ?? "";
    return { for: "blocked", text: `is blocked at \`${state.stage}\`: ${why}`, approvers: [] };
  }
  return undefined;
}

/** Tells the channels about tickets that wait. A message that cannot be sent is logged, not tried again. */
export class Notifier {
  readonly #channels: readonly Channel[];
  readonly #secret: (name: string) => Promise<Secret>;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;

  constructor(options: {
    channels: readonly Channel[];
    /** `notifications_<name>`, by `<name>`. */
    secret: (name: string) => Promise<Secret>;
    fetch?: typeof fetch;
    logger: Logger;
  }) {
    this.#channels = options.channels;
    this.#secret = options.secret;
    this.#fetch = options.fetch ?? fetch;
    this.#logger = options.logger;
  }

  get any(): boolean {
    return this.#channels.length > 0;
  }

  async send(waiting: Waiting): Promise<void> {
    const to = this.#channels.filter(
      (channel) =>
        channel.events.includes(waiting.for) &&
        (channel.projects.length === 0 || channel.projects.includes(waiting.project)),
    );
    await Promise.all(to.map((channel) => this.#deliver(channel, waiting)));
  }

  /** Tells the channels for `budget` about the projects it concerns; each failure is logged. */
  async sendBudget(alert: BudgetAlert): Promise<void> {
    await this.#sendCost(alert.projects, alert.scope, (kind) =>
      costPayload(kind, budgetText(alert), alert.link, "Costs in nightmill", {
        event: "budget.alert",
        ...alert,
      }),
    );
  }

  /** Tells the channels for `budget` of the project about unusual costs; each failure is logged. */
  async sendUnusual(alert: UnusualCost): Promise<void> {
    await this.#sendCost([alert.project], alert.project, (kind) =>
      costPayload(
        kind,
        unusualText(alert),
        alert.link,
        alert.ticket === null ? "Costs in nightmill" : "Ticket in nightmill",
        { event: "cost.unusual", ...alert },
      ),
    );
  }

  /** A project's autonomy was tightened, and why. */
  async sendAutonomy(change: {
    project: string;
    text: string;
    link: string | null;
  }): Promise<void> {
    await this.#sendCost(
      [change.project],
      change.project,
      (kind) =>
        costPayload(
          kind,
          `${change.project}: ${change.text}`,
          change.link,
          "Project in nightmill",
          {
            event: "project.autonomy_tightened",
            ...change,
          },
        ),
      "autonomy",
    );
  }

  async #sendCost(
    projects: readonly string[] | null,
    scope: string,
    payload: (kind: Channel["kind"]) => unknown,
    event: "budget" | "autonomy" = "budget",
  ): Promise<void> {
    const to = this.#channels.filter(
      (channel) =>
        channel.events.includes(event) &&
        (channel.projects.length === 0 ||
          projects === null ||
          channel.projects.some((project) => projects.includes(project))),
    );
    await Promise.all(
      to.map(async (channel) => {
        try {
          await this.#postBody(channel, payload(channel.kind));
        } catch (error) {
          this.#logger.warn(
            `cannot send ${event === "budget" ? "a budget alert" : "a message about autonomy"}`,
            {
              channel: channel.name,
              scope,
              reason: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }),
    );
  }

  /**
   * What a `notify` stage says, to the channels it names; only those that may
   * hear about the project. A channel that cannot be reached is logged.
   */
  async sendStage(names: readonly string[], reached: StageReached): Promise<void> {
    const to = this.#channels.filter(
      (channel) =>
        names.includes(channel.name) &&
        (channel.projects.length === 0 || channel.projects.includes(reached.project)),
    );
    await Promise.all(
      to.map(async (channel) => {
        try {
          await this.#postBody(
            channel,
            costPayload(channel.kind, stageText(reached), reached.link, "Ticket in nightmill", {
              event: "stage.reached",
              ...reached,
            }),
          );
        } catch (error) {
          this.#logger.warn("cannot send a stage's message", {
            channel: channel.name,
            ticketId: reached.ticket.id,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
  }

  /** A message that says the channel works; throws if it does not. */
  async test(name: string, link: string | null): Promise<void> {
    const channel = this.#channels.find((each) => each.name === name);
    if (channel === undefined) throw new Error(`there is no channel ${name}`);
    await this.#post(channel, {
      project: "nightmill",
      ticket: { id: "test", externalId: "TEST", title: "A test message", url: null },
      for: "gate",
      stage: null,
      text: "says hello: notifications reach this channel",
      approvers: [],
      link,
    });
  }

  async #deliver(channel: Channel, waiting: Waiting): Promise<void> {
    try {
      await this.#post(channel, waiting);
    } catch (error) {
      this.#logger.warn("cannot send a notification", {
        channel: channel.name,
        ticketId: waiting.ticket.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #post(channel: Channel, waiting: Waiting): Promise<void> {
    await this.#postBody(channel, payload(channel.kind, waiting));
  }

  async #postBody(channel: Channel, message: unknown): Promise<void> {
    const address = new URL((await this.#secret(channel.name)).reveal());
    if (address.protocol !== "https:") throw new Error("the address must start with https://");
    const signing =
      channel.kind === "webhook"
        ? await this.#secret(`${channel.name}_signing_key`).catch(() => undefined)
        : undefined;
    const body = JSON.stringify(message);
    const response = await this.#fetch(address, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "nightmill",
        ...(signing && {
          "x-nightmill-signature": `sha256=${createHmac("sha256", signing.reveal()).update(body).digest("hex")}`,
        }),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    // The address is a secret: never in the message.
    if (!response.ok) throw new Error(`${address.host} answered ${response.status}`);
  }
}

/** The line a chat shows, without anything the chat would take as markup. */
export function messageText(waiting: Waiting, plain: (text: string) => string = (t) => t): string {
  const who =
    waiting.approvers.length > 0 ? ` Who may decide: ${waiting.approvers.join(", ")}.` : "";
  return `${plain(waiting.project)} ${plain(waiting.ticket.externalId)} "${plain(waiting.ticket.title)}" ${plain(waiting.text)}.${plain(who)}`;
}

function payload(kind: Channel["kind"], waiting: Waiting): unknown {
  if (kind === "slack") {
    const text = messageText(waiting, slackEscape);
    return { text: waiting.link === null ? text : `${text} <${waiting.link}|Open in nightmill>` };
  }
  if (kind === "teams") {
    return {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [{ type: "TextBlock", text: messageText(waiting, markdownEscape), wrap: true }],
            ...(waiting.link !== null && {
              actions: [{ type: "Action.OpenUrl", title: "Open in nightmill", url: waiting.link }],
            }),
          },
        },
      ],
    };
  }
  return { event: "ticket.waiting", ...waiting };
}

/** A cost message: `text` for chats, `body` with `text` for webhooks. */
function costPayload(
  kind: Channel["kind"],
  line: string,
  link: string | null,
  label: string,
  body: Record<string, unknown>,
): unknown {
  if (kind === "slack") {
    const text = slackEscape(line);
    return { text: link === null ? text : `${text} <${link}|${label}>` };
  }
  if (kind === "teams") {
    return {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [{ type: "TextBlock", text: markdownEscape(line), wrap: true }],
            ...(link !== null && {
              actions: [{ type: "Action.OpenUrl", title: label, url: link }],
            }),
          },
        },
      ],
    };
  }
  return { ...body, text: line };
}

/** Slack's three characters, and no mentions such as `<!channel>`. */
function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function markdownEscape(text: string): string {
  return text.replace(/[\\`*_[\]<>#|~]/g, (character) => `\\${character}`);
}
