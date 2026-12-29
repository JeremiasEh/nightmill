import {
  type Logger,
  progressLink,
  type RepoRef,
  type TicketProgress,
  type TrackedTicket,
  type Tracker,
} from "@nightmill/sdk";
import { GitHubApp, type GitHubAppOptions } from "./app.js";

export interface GitHubIssuesOptions extends GitHubAppOptions {
  repo: RepoRef;
  /** An open issue with this label is a ticket. */
  label: string;
  logger: Logger;
}

/** In tokens of their own, so that the app needs them only if issues are used. */
const READ = { issues: "read", metadata: "read" };
const WRITE = { issues: "write" };

const ID = /^issue-([1-9]\d{0,9})$/;
const PAGE = 50;
const MAX_PAGES = 10;
/** Marks nightmill's one comment, which it updates. */
const MARKER = "<!-- nightmill:progress -->";

interface Actor {
  login: string;
}

interface IssueNode {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "OPEN" | "CLOSED";
  updatedAt: string;
  lastEditedAt: string | null;
  editor: Actor | null;
  labels: { nodes: { name: string }[] };
  /** Oldest first. */
  timelineItems: {
    nodes: (
      | {
          __typename: "LabeledEvent";
          createdAt: string;
          actor: Actor | null;
          label: { name: string };
        }
      | { __typename: "RenamedTitleEvent"; createdAt: string; actor: Actor | null }
    )[];
  };
}

/** The text and who touched it, in one query: nothing can change in between. */
const FIELDS = `
  number title body url state updatedAt lastEditedAt
  editor { login }
  labels(first: 50) { nodes { name } }
  timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
    nodes {
      __typename
      ... on LabeledEvent { createdAt actor { login } label { name } }
      ... on RenamedTitleEvent { createdAt actor { login } }
    }
  }`;

const LIST = `query ($owner: String!, $name: String!, $label: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, labels: [$label], first: ${PAGE}, after: $after,
           orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${FIELDS} }
    }
  }
}`;

const ONE = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { ${FIELDS} } }
}`;

/** Without HTML comments: they do not show on GitHub, so whoever set the label has not seen them. */
export function visibleText(markdown: string): string {
  return markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim();
}

const STATUS: Record<TicketProgress["status"], (stage: string) => string> = {
  open: () => "nightmill has taken this issue.",
  running: (stage) => `nightmill is working on this${stage}.`,
  waiting: (stage) => `nightmill is waiting for you${stage}.`,
  done: () => "nightmill is done with this.",
  cancelled: () => "nightmill has stopped working on this.",
};

/**
 * GitHub Issues as tickets: the open ones with a certain label.
 *
 * An issue's text becomes an agent's instructions, and on a public repository
 * anyone can write one. So the label counts only if someone with write access
 * set it, and only as long as nobody else has changed the text since.
 */
export class GitHubIssuesTracker implements Tracker {
  readonly #app: GitHubApp;
  readonly #options: GitHubIssuesOptions;
  /** What has been logged about an issue, to say it only once. */
  readonly #refused = new Map<number, string>();

  constructor(options: GitHubIssuesOptions) {
    this.#options = options;
    this.#app = new GitHubApp(options);
  }

  async listTickets(): Promise<TrackedTicket[]> {
    const { repo, label } = this.#options;
    const writers = new Map<string, Promise<boolean>>();
    const tickets: TrackedTicket[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: IssueNode[];
          };
        };
      } = await this.#app.graphql(repo, LIST, { ...this.#app.repo(repo), label, after }, READ);
      const { nodes, pageInfo } = data.repository.issues;
      for (const issue of nodes) {
        const ticket = await this.#ticket(issue, writers);
        if (ticket !== undefined) tickets.push(ticket);
      }
      if (!pageInfo.hasNextPage) return tickets;
      after = pageInfo.endCursor;
    }
    this.#options.logger.warn("too many issues have the label; taking the oldest ones", {
      label,
      taken: PAGE * MAX_PAGES,
    });
    return tickets;
  }

  async getTicket(externalId: string): Promise<TrackedTicket | undefined> {
    const { repo } = this.#options;
    const data = await this.#app.graphql<{ repository: { issue: IssueNode | null } }>(
      repo,
      ONE,
      { ...this.#app.repo(repo), number: this.#number(externalId) },
      READ,
    );
    const { issue } = data.repository;
    return issue === null ? undefined : this.#ticket(issue, new Map());
  }

  closes(externalId: string): string {
    return `Closes #${this.#number(externalId)}`;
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
    const { repo } = this.#options;
    const { owner, name } = this.#app.repo(repo);
    const number = this.#number(externalId);
    const comments = await this.#app.list<{
      id: number;
      body: string | null;
      performed_via_github_app: { id: number; client_id?: string } | null;
    }>(repo, `/repos/${owner}/${name}/issues/${number}/comments`, { permissions: READ });
    const { appId } = this.#options;
    const own = comments.find(
      ({ body: text, performed_via_github_app: app }) =>
        // Anyone can write the marker; only our own comment can be edited.
        app != null &&
        (String(app.id) === appId || app.client_id === appId) &&
        text?.startsWith(MARKER),
    );
    if (own?.body === body) return;
    if (own === undefined) await this.comment(externalId, body);
    else {
      const path = `/repos/${owner}/${name}/issues/comments/${own.id}`;
      await this.#app.api(repo, "PATCH", path, { body }, WRITE);
    }
  }

  async comment(externalId: string, body: string): Promise<void> {
    const { repo } = this.#options;
    const { owner, name } = this.#app.repo(repo);
    const path = `/repos/${owner}/${name}/issues/${this.#number(externalId)}/comments`;
    await this.#app.api(repo, "POST", path, { body }, WRITE);
  }

  #number(externalId: string): number {
    const number = ID.exec(externalId)?.[1];
    if (number === undefined) throw new Error(`not an issue: ${externalId}`);
    return Number(number);
  }

  async #ticket(
    issue: IssueNode,
    writers: Map<string, Promise<boolean>>,
  ): Promise<TrackedTicket | undefined> {
    const refusal = await this.#refusal(issue, writers);
    if (refusal !== undefined) {
      if (refusal !== "" && this.#refused.get(issue.number) !== refusal) {
        this.#options.logger.warn("not taking an issue", { issue: issue.url, reason: refusal });
      }
      this.#refused.set(issue.number, refusal);
      return undefined;
    }
    this.#refused.delete(issue.number);
    return {
      externalId: `issue-${issue.number}`,
      title: issue.title,
      body: visibleText(issue.body),
      labels: issue.labels.nodes.map(({ name }) => name),
      url: issue.url,
      updatedAt: new Date(issue.updatedAt),
    };
  }

  /** Why an issue is no ticket; empty if it simply is not meant to be one. */
  async #refusal(
    issue: IssueNode,
    writers: Map<string, Promise<boolean>>,
  ): Promise<string | undefined> {
    const label = this.#options.label.toLowerCase();
    const isLabel = (name: string) => name.toLowerCase() === label;
    if (issue.state !== "OPEN" || !issue.labels.nodes.some(({ name }) => isLabel(name))) return "";
    const mayWrite = async (actor: Actor | null) => {
      if (actor === null) return false;
      const known = writers.get(actor.login);
      const answer = known ?? this.#app.canWrite(this.#options.repo, actor.login);
      if (known === undefined) writers.set(actor.login, answer);
      return answer;
    };
    const events = issue.timelineItems.nodes;
    const labeled = events.findLast(
      (event) => event.__typename === "LabeledEvent" && isLabel(labelOf(event)),
    );
    // Issue templates can set labels in the name of whoever opens the issue.
    if (labeled === undefined || !(await mayWrite(labeled.actor))) {
      return "its label was not set by someone with write access";
    }
    const since = Date.parse(labeled.createdAt);
    const changes = events
      .filter((event) => event.__typename === "RenamedTitleEvent")
      .map(({ createdAt, actor }) => ({ at: Date.parse(createdAt), actor }));
    if (issue.lastEditedAt !== null) {
      changes.push({ at: Date.parse(issue.lastEditedAt), actor: issue.editor });
    }
    for (const { at, actor } of changes) {
      // GitHub's times are in seconds: the same one may well be afterwards.
      if (at >= since && !(await mayWrite(actor))) {
        return "someone without write access changed it after it was labeled; set the label again";
      }
    }
    return undefined;
  }
}

function labelOf(event: IssueNode["timelineItems"]["nodes"][number]): string {
  return event.__typename === "LabeledEvent" ? event.label.name : "";
}
