import {
  type Logger,
  progressLink,
  type RepoRef,
  type TicketProgress,
  type TrackedTicket,
  type Tracker,
} from "@nightmill/sdk";
import { GitLabApi, type GitLabApiOptions, GitLabError } from "./api.js";

export interface GitLabIssuesOptions extends GitLabApiOptions {
  repo: RepoRef;
  /** An open issue with this label is a ticket. */
  label: string;
  logger: Logger;
}

interface User {
  id: number;
  username: string;
  bot?: boolean;
}

interface IssueJson {
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  web_url: string;
  state: "opened" | "closed";
  updated_at: string;
  created_at: string;
  author: User;
}

const ID = /^issue-([1-9]\d{0,9})$/;
const DEVELOPER = 30;
const MAX_TICKETS = 500;
/** Marks nightmill's one comment, which it updates. */
const MARKER = "<!-- nightmill:progress -->";
/** System notes about the text; GitLab writes them in English. */
const TEXT_CHANGED = /^changed (the )?(description|title)\b/i;

const STATUS: Record<TicketProgress["status"], (stage: string) => string> = {
  open: () => "nightmill has taken this issue.",
  running: (stage) => `nightmill is working on this${stage}.`,
  waiting: (stage) => `nightmill is waiting for you${stage}.`,
  done: () => "nightmill is done with this.",
  cancelled: () => "nightmill has stopped working on this.",
};

/** Without HTML comments: they do not show on GitLab, so whoever set the label has not seen them. */
export function visibleText(markdown: string): string {
  return markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim();
}

/**
 * GitLab issues as tickets: the open ones with a certain label.
 *
 * An issue's text becomes an agent's instructions, and on a public project
 * anyone can write one. So the label counts only if a person who may push
 * set it, and only as long as nobody else has changed the text since.
 */
export class GitLabIssuesTracker implements Tracker {
  readonly #api: GitLabApi;
  readonly #options: GitLabIssuesOptions;
  /** What was decided about an issue, as long as it has not changed since. */
  readonly #seen = new Map<number, { updated: string; ticket?: TrackedTicket; refusal?: string }>();

  constructor(options: GitLabIssuesOptions) {
    this.#options = options;
    this.#api = new GitLabApi(options);
  }

  async listTickets(): Promise<TrackedTicket[]> {
    const { repo, label } = this.#options;
    const query = new URLSearchParams({
      state: "opened",
      labels: label,
      order_by: "created_at",
      sort: "asc",
    });
    const issues = await this.#api.list<IssueJson>(`${this.#api.project(repo)}/issues?${query}`);
    if (issues.length > MAX_TICKETS) {
      this.#options.logger.warn("too many issues have the label; taking the oldest ones", {
        label,
        taken: MAX_TICKETS,
      });
    }
    const tickets: TrackedTicket[] = [];
    for (const issue of issues.slice(0, MAX_TICKETS)) {
      const ticket = await this.#ticket(issue);
      if (ticket !== undefined) tickets.push(ticket);
    }
    return tickets;
  }

  async getTicket(externalId: string): Promise<TrackedTicket | undefined> {
    let issue: IssueJson;
    try {
      issue = await this.#api.request<IssueJson>("GET", this.#path(externalId));
    } catch (error) {
      if (error instanceof GitLabError && error.status === 404) return undefined;
      throw error;
    }
    if (issue.state !== "opened" || !issue.labels.includes(this.#options.label)) return undefined;
    // Read again right before a run, whatever was seen before.
    this.#seen.delete(issue.iid);
    return this.#ticket(issue);
  }

  closes(externalId: string): string {
    return `Closes #${this.#iid(externalId)}`;
  }

  /** One comment that always says how things are, instead of a new one each time. */
  async reportProgress(
    externalId: string,
    { status, stage, note, link }: TicketProgress,
  ): Promise<void> {
    const at = stage === undefined ? "" : ` (stage \`${stage}\`)`;
    const body = [
      MARKER,
      STATUS[status](at),
      ...(note === undefined ? [] : ["", note]),
      ...progressLink(link),
    ].join("\n");
    const me = await this.#api.me();
    const notes = await this.#api.list<{ id: number; body: string; system: boolean; author: User }>(
      `${this.#path(externalId)}/notes?sort=asc&order_by=created_at`,
    );
    // Anyone can write the marker; only our own comment counts.
    const own = notes.find(
      (each) => !each.system && each.author.id === me.id && each.body.startsWith(MARKER),
    );
    if (own?.body === body) return;
    if (own === undefined) await this.comment(externalId, body);
    else await this.#api.request("PUT", `${this.#path(externalId)}/notes/${own.id}`, { body });
  }

  async comment(externalId: string, body: string): Promise<void> {
    await this.#api.request("POST", `${this.#path(externalId)}/notes`, { body });
  }

  #iid(externalId: string): number {
    const iid = ID.exec(externalId)?.[1];
    if (iid === undefined) throw new Error(`not an issue: ${externalId}`);
    return Number(iid);
  }

  #path(externalId: string): string {
    return `${this.#api.project(this.#options.repo)}/issues/${this.#iid(externalId)}`;
  }

  async #ticket(issue: IssueJson): Promise<TrackedTicket | undefined> {
    const seen = this.#seen.get(issue.iid);
    if (seen?.updated === issue.updated_at) return seen.ticket;
    const refusal = await this.#refusal(issue);
    if (refusal !== undefined) {
      if (seen?.refusal !== refusal) {
        this.#options.logger.warn("not taking an issue", { issue: issue.web_url, reason: refusal });
      }
      this.#seen.set(issue.iid, { updated: issue.updated_at, refusal });
      return undefined;
    }
    const ticket: TrackedTicket = {
      externalId: `issue-${issue.iid}`,
      title: issue.title,
      body: visibleText(issue.description ?? ""),
      labels: issue.labels,
      url: issue.web_url,
      updatedAt: new Date(issue.updated_at),
    };
    this.#seen.set(issue.iid, { updated: issue.updated_at, ticket });
    return ticket;
  }

  /** Why an issue is no ticket, if it is none. */
  async #refusal(issue: IssueJson): Promise<string | undefined> {
    const { repo, label } = this.#options;
    const path = this.#path(`issue-${issue.iid}`);
    const [events, notes] = await Promise.all([
      this.#api.list<{
        user: User | null;
        created_at: string;
        action: "add" | "remove";
        label: { name: string } | null;
      }>(`${path}/resource_label_events`),
      this.#api.list<{ body: string; system: boolean; created_at: string; author: User }>(
        `${path}/notes?sort=asc&order_by=created_at`,
      ),
    ]);
    const added = events
      .filter((event) => event.action === "add" && event.label?.name === label)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .at(-1);
    // Without an event, the label came with the issue: from whoever opened it.
    const setter = added === undefined ? issue.author : added.user;
    const since = Date.parse(added?.created_at ?? issue.created_at);
    if (setter === null) return "nobody known set the label";
    if (setter.bot === true) return `the label was set by a bot (${setter.username})`;
    if ((await this.#api.role(repo, setter.id)) < DEVELOPER) {
      return `the label was set by ${setter.username}, who may not push to the project`;
    }
    const changed = notes.find(
      (note) =>
        note.system &&
        Date.parse(note.created_at) >= since &&
        note.author.id !== setter.id &&
        TEXT_CHANGED.test(note.body),
    );
    if (changed !== undefined) {
      return (
        `${changed.author.username} changed the text after ${setter.username} set the label; ` +
        "set it again once you have read it"
      );
    }
    return undefined;
  }
}
