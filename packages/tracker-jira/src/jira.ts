import {
  type Logger,
  progressLink,
  RateLimitedError,
  rateLimitedUntil,
  type Secret,
  type TicketProgress,
  type TrackedTicket,
  type Tracker,
} from "@nightmill/sdk";
import { markdownToWiki } from "./wiki.js";

export interface JiraOptions {
  /** The site, such as `https://acme.atlassian.net`, or Data Center's base URL. */
  url: string;
  /** `cloud`: an account's email and API token. `data-center`: a personal access token. */
  api: "cloud" | "data-center";
  /** The project key, such as `SHOP`. */
  project: string;
  /** An open issue with this label is a ticket. */
  label: string;
  /** For Jira Cloud: whose API token it is. */
  email?: string | undefined;
  token: Secret;
  /**
   * The transition that marks an issue done, such as `Done`; left out, the
   * only one to a done status; `false`: nightmill leaves the status alone.
   */
  doneTransition?: string | false | undefined;
  /** The same for into work, such as `In Progress`, once nightmill starts. */
  progressTransition?: string | false | undefined;
  logger: Logger;
  /** For tests. */
  fetch?: typeof fetch;
}

/** The property that marks nightmill's one progress comment, which it updates. */
const PROGRESS = "nightmill.progress";
const KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d{0,9}$/;
const PAGE = 50;
const MAX_TICKETS = 500;
const FIELDS = ["summary", "description", "labels", "updated", "created", "creator"];

/** The tracker answered with an error. Never contains credentials. */
export class JiraError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "JiraError";
  }
}

interface User {
  accountId?: string;
  key?: string;
  name?: string;
  displayName?: string;
  /** Cloud: `atlassian` for people, `app` for apps such as Automation. */
  accountType?: string;
}

interface History {
  author?: User;
  created: string;
  items: { field: string; fromString: string | null; toString: string | null }[];
}

interface Issue {
  key: string;
  fields: {
    summary: string;
    description: string | null;
    labels: string[];
    updated: string;
    created: string;
    creator?: User;
  };
  changelog?: { histories: History[]; total?: number; maxResults?: number };
}

const STATUS: Record<TicketProgress["status"], (stage: string) => string> = {
  open: () => "nightmill has taken this issue.",
  running: (stage) => `nightmill is working on this${stage}.`,
  waiting: (stage) => `nightmill is waiting for you${stage}.`,
  done: () => "nightmill is done with this.",
  cancelled: () => "nightmill has stopped working on this.",
};

const userId = (user: User | undefined) => user?.accountId ?? user?.key ?? user?.name;
const words = (text: string | null) => (text ?? "").split(/\s+/).filter(Boolean);

/**
 * Jira issues as tickets: the open ones of a project with a certain label.
 *
 * An issue's text becomes an agent's instructions. So the label counts only
 * if a person set it, not an app, and only as long as nobody else has changed
 * the summary or description since; who may set labels is up to the
 * project's permissions in Jira.
 */
export class JiraTracker implements Tracker {
  readonly #options: JiraOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  /** What was decided about an issue, as long as it has not changed since. */
  readonly #seen = new Map<string, { updated: string; ticket?: TrackedTicket; refusal?: string }>();
  #me: Promise<string | undefined> | undefined;

  constructor(options: JiraOptions) {
    this.#options = options;
    this.#base = options.url.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  async listTickets(): Promise<TrackedTicket[]> {
    const { project, label } = this.#options;
    const jql = `project = "${project}" AND labels = "${label}" AND statusCategory != Done ORDER BY created ASC`;
    const found: { key: string; updated: string }[] = [];
    let page: string | number | undefined;
    while (found.length < MAX_TICKETS) {
      const { issues, next } = await this.#search(jql, page);
      for (const issue of issues) found.push({ key: issue.key, updated: issue.fields.updated });
      if (next === undefined) break;
      page = next;
    }
    if (found.length >= MAX_TICKETS) {
      this.#options.logger.warn("too many Jira issues have the label; taking the oldest ones", {
        label,
        taken: MAX_TICKETS,
      });
    }
    const tickets: TrackedTicket[] = [];
    for (const { key, updated } of found.slice(0, MAX_TICKETS)) {
      const seen = this.#seen.get(key);
      const ticket = seen?.updated === updated ? seen.ticket : await this.getTicket(key);
      if (ticket !== undefined) tickets.push(ticket);
    }
    return tickets;
  }

  async getTicket(externalId: string): Promise<TrackedTicket | undefined> {
    const key = this.#key(externalId);
    let issue: Issue;
    try {
      issue = await this.#request<Issue>(
        "GET",
        `/rest/api/2/issue/${key}?fields=${FIELDS.join(",")},status&expand=changelog`,
      );
    } catch (error) {
      if (error instanceof JiraError && error.status === 404) return undefined;
      throw error;
    }
    const status = (issue.fields as { status?: { statusCategory?: { key?: string } } }).status;
    if (
      status?.statusCategory?.key === "done" ||
      !issue.fields.labels.includes(this.#options.label)
    ) {
      return undefined;
    }
    const histories = await this.#histories(issue);
    const refusal = this.#refusal(issue, histories);
    const before = this.#seen.get(key);
    if (refusal !== undefined) {
      if (before?.refusal !== refusal) {
        this.#options.logger.warn("not taking a Jira issue", { issue: key, reason: refusal });
      }
      this.#seen.set(key, { updated: issue.fields.updated, refusal });
      return undefined;
    }
    const ticket: TrackedTicket = {
      externalId: key,
      title: issue.fields.summary,
      body: (issue.fields.description ?? "").trim(),
      labels: issue.fields.labels,
      url: `${this.#base}/browse/${key}`,
      updatedAt: new Date(issue.fields.updated),
    };
    this.#seen.set(key, { updated: issue.fields.updated, ticket });
    return ticket;
  }

  /** One comment that always says how things are, instead of a new one each time. */
  async reportProgress(
    externalId: string,
    { status, stage, note, link }: TicketProgress,
  ): Promise<void> {
    const key = this.#key(externalId);
    const at = stage === undefined ? "" : ` (stage \`${stage}\`)`;
    const body = markdownToWiki(
      [STATUS[status](at), ...(note === undefined ? [] : ["", note]), ...progressLink(link)].join(
        "\n",
      ),
    );
    const me = await this.#myself();
    const { comments } = await this.#request<{
      comments: { id: string; author?: User; body: string; properties?: { key: string }[] }[];
    }>("GET", `/rest/api/2/issue/${key}/comment?expand=properties&maxResults=100&orderBy=-created`);
    // Anyone can set a property; only our own comment counts.
    const own = comments.find(
      (comment) =>
        me !== undefined &&
        userId(comment.author) === me &&
        comment.properties?.some((property) => property.key === PROGRESS),
    );
    if (own?.body === body) return;
    if (own === undefined) {
      await this.#request("POST", `/rest/api/2/issue/${key}/comment`, {
        body,
        properties: [{ key: PROGRESS, value: { progress: true } }],
      });
    } else {
      await this.#request("PUT", `/rest/api/2/issue/${key}/comment/${own.id}`, { body });
    }
    if (status === "running" || status === "waiting") {
      await this.#move(key, "indeterminate", this.#options.progressTransition);
    } else if (status === "done") {
      await this.#move(key, "done", this.#options.doneTransition);
    }
  }

  async comment(externalId: string, body: string): Promise<void> {
    await this.#request("POST", `/rest/api/2/issue/${this.#key(externalId)}/comment`, {
      body: markdownToWiki(body),
    });
  }

  /**
   * Moves the issue on: into work once nightmill starts, to done once it is.
   * With the transition named in the settings, or else the only one the
   * issue offers to a status of that category. Only forward: never out of
   * done, and into work only from a status not yet started (To Do).
   */
  async #move(key: string, to: "indeterminate" | "done", named: string | false | undefined) {
    if (named === false) return;
    const { fields } = await this.#request<{
      fields: { status?: { name?: string; statusCategory?: { key?: string } } };
    }>("GET", `/rest/api/2/issue/${key}?fields=status`);
    const now = fields.status?.statusCategory?.key;
    if (now === "done" || (to === "indeterminate" && now !== "new")) return;
    const { transitions } = await this.#request<{
      transitions: { id: string; name: string; to?: { statusCategory?: { key?: string } } }[];
    }>("GET", `/rest/api/2/issue/${key}/transitions`);
    let found = transitions.filter((transition) =>
      named === undefined
        ? transition.to?.statusCategory?.key === to
        : transition.name.toLowerCase() === named.toLowerCase(),
    );
    // Several ways into work, such as In Progress and In Review: the one about progress.
    if (named === undefined && found.length > 1 && to === "indeterminate") {
      const progress = found.filter(({ name }) => /progress/i.test(name));
      if (progress.length === 1) found = progress;
    }
    const transition = found.length === 1 ? found[0] : undefined;
    if (transition === undefined) {
      const setting = to === "done" ? "doneTransition" : "progressTransition";
      this.#options.logger.warn(
        named === undefined
          ? `the Jira issue offers no single transition to move it on; name one in \`${setting}\``
          : "the Jira issue offers no such transition",
        {
          issue: key,
          ...(named === undefined ? {} : { transition: named }),
          from: fields.status?.name,
          offered: transitions.map(({ name }) => name),
        },
      );
      return;
    }
    await this.#request("POST", `/rest/api/2/issue/${key}/transitions`, {
      transition: { id: transition.id },
    });
  }

  /** Why an issue is no ticket for nightmill, if it is none. */
  #refusal(issue: Issue, histories: History[]): string | undefined {
    const { label } = this.#options;
    // Who set the label last, and when: from the history, or at the start.
    let setter: User | undefined = issue.fields.creator;
    let since = issue.fields.created;
    for (const history of histories) {
      for (const item of history.items) {
        if (item.field !== "labels") continue;
        const added =
          words(item.toString).includes(label) && !words(item.fromString).includes(label);
        if (added) {
          setter = history.author;
          since = history.created;
        }
      }
    }
    if (setter === undefined || userId(setter) === undefined) {
      return "nobody known set the label";
    }
    if (setter.accountType === "app") {
      return `the label was set by an app (${setter.displayName ?? userId(setter)}), not a person`;
    }
    const sinceTime = Date.parse(since);
    for (const history of histories) {
      if (Date.parse(history.created) < sinceTime) continue;
      const changed = history.items.find(
        (item) => item.field === "summary" || item.field === "description",
      );
      if (changed !== undefined && userId(history.author) !== userId(setter)) {
        return (
          `${history.author?.displayName ?? "someone"} changed the ${changed.field} after ` +
          `${setter.displayName ?? "the person who set the label"} set it; set the label again once you have read it`
        );
      }
    }
    return undefined;
  }

  /** The whole history, oldest first: Cloud gives only the latest part with the issue. */
  async #histories(issue: Issue): Promise<History[]> {
    let histories = issue.changelog?.histories ?? [];
    const total = issue.changelog?.total ?? histories.length;
    if (this.#options.api === "cloud" && histories.length < total) {
      histories = [];
      for (let start = 0; start < total && start < 5000; start += 100) {
        const page = await this.#request<{ values: History[]; isLast?: boolean }>(
          "GET",
          `/rest/api/2/issue/${issue.key}/changelog?startAt=${start}&maxResults=100`,
        );
        histories.push(...page.values);
        if (page.isLast !== false || page.values.length === 0) break;
      }
    }
    return [...histories].sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
  }

  async #search(
    jql: string,
    page: string | number | undefined,
  ): Promise<{ issues: Issue[]; next?: string | number }> {
    if (this.#options.api === "cloud") {
      const answer = await this.#request<{ issues: Issue[]; nextPageToken?: string }>(
        "POST",
        "/rest/api/2/search/jql",
        { jql, fields: ["updated"], maxResults: PAGE, ...(page ? { nextPageToken: page } : {}) },
      );
      return {
        issues: answer.issues,
        ...(answer.nextPageToken ? { next: answer.nextPageToken } : {}),
      };
    }
    const startAt = typeof page === "number" ? page : 0;
    const answer = await this.#request<{ issues: Issue[]; total: number }>(
      "POST",
      "/rest/api/2/search",
      {
        jql,
        fields: ["updated"],
        startAt,
        maxResults: PAGE,
      },
    );
    const next = startAt + answer.issues.length;
    return {
      issues: answer.issues,
      ...(answer.issues.length > 0 && next < answer.total ? { next } : {}),
    };
  }

  #myself(): Promise<string | undefined> {
    this.#me ??= this.#request<User>("GET", "/rest/api/2/myself").then(userId, (error) => {
      this.#me = undefined;
      throw error;
    });
    return this.#me;
  }

  #key(externalId: string): string {
    if (!KEY.test(externalId)) throw new Error(`not a Jira issue key: ${externalId}`);
    return externalId;
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { api, email, token } = this.#options;
    const authorization =
      api === "cloud"
        ? `Basic ${Buffer.from(`${email}:${token.reveal()}`).toString("base64")}`
        : `Bearer ${token.reveal()}`;
    const response = await this.#fetch(`${this.#base}${path}`, {
      method,
      headers: {
        authorization,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      const until = rateLimitedUntil(response.status, response.headers);
      if (until !== undefined) {
        throw new RateLimitedError(
          `Jira asks to wait until ${until.toISOString()} (${method} ${path.split("?")[0]})`,
          until,
        );
      }
      let message = response.statusText || "request failed";
      try {
        const parsed = JSON.parse(text) as {
          errorMessages?: string[];
          errors?: Record<string, string>;
        };
        message =
          [...(parsed.errorMessages ?? []), ...Object.values(parsed.errors ?? {})].join("; ") ||
          message;
      } catch {}
      throw new JiraError(
        response.status,
        `Jira answered ${response.status} to ${method} ${path.split("?")[0]}: ${message}`,
      );
    }
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }
}
