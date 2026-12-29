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

export interface LinearOptions {
  /** The team's key, such as `ENG`. */
  team: string;
  /** An open issue of the team with this label is a ticket. */
  label: string;
  /** The workflow state that marks an issue done, such as `Done`, if nightmill should set it. */
  doneState?: string | undefined;
  /** The state once nightmill starts, such as `In Progress`; left out, the team's first started one; `false`: none. */
  progressState?: string | false | undefined;
  /** A personal API key, or an OAuth access token. */
  token: Secret;
  logger: Logger;
  /** For tests. */
  fetch?: typeof fetch;
}

const API = "https://api.linear.app/graphql";
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[1-9]\d{0,9}$/;
const MAX_TICKETS = 500;
const PAGE = 50;

/** Linear answered with an error. Never contains the token. */
export class LinearError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinearError";
  }
}

interface User {
  id: string;
  name?: string;
}

interface History {
  createdAt: string;
  actor?: User | null;
  /** Set when an app or integration made the change, not a person. */
  botActor?: { name?: string | null } | null;
  addedLabels?: { name: string }[] | null;
  fromTitle?: string | null;
  toTitle?: string | null;
  updatedDescription?: boolean | null;
}

interface Issue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  creator?: User | null;
  team: { key: string };
  state: { type: string };
  labels: { nodes: { name: string }[] };
  history: { nodes: History[] };
}

const STATUS: Record<TicketProgress["status"], (stage: string) => string> = {
  open: () => "nightmill has taken this issue.",
  running: (stage) => `nightmill is working on this${stage}.`,
  waiting: (stage) => `nightmill is waiting for you${stage}.`,
  done: () => "nightmill is done with this.",
  cancelled: () => "nightmill has stopped working on this.",
};
const OWN = /^nightmill (has|is) /;
const CLOSED = new Set(["completed", "canceled"]);

const ISSUE = `
  id identifier title description url createdAt updatedAt
  creator { id name }
  team { key }
  state { type }
  labels(first: 50) { nodes { name } }
  history(first: 100) {
    nodes {
      createdAt
      actor { id name }
      botActor { name }
      addedLabels { name }
      fromTitle toTitle updatedDescription
    }
  }`;

/**
 * Linear issues as tickets: the open ones of a team with a certain label.
 *
 * An issue's text becomes an agent's instructions. So the label counts only
 * if a person set it, not an app or integration, and only as long as nobody
 * else has changed the title or description since.
 */
export class LinearTracker implements Tracker {
  readonly #options: LinearOptions;
  readonly #fetch: typeof fetch;
  /** What was decided about an issue, as long as it has not changed since. */
  readonly #seen = new Map<string, { updated: string; ticket?: TrackedTicket; refusal?: string }>();
  #me: Promise<string> | undefined;

  constructor(options: LinearOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  async listTickets(): Promise<TrackedTicket[]> {
    const { team, label } = this.#options;
    const found: { identifier: string; updatedAt: string }[] = [];
    let after: string | null = null;
    while (found.length < MAX_TICKETS) {
      const answer: {
        issues: {
          nodes: { identifier: string; updatedAt: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } = await this.#query(
        `query Tickets($team: String!, $label: String!, $after: String) {
          issues(
            first: ${PAGE}, after: $after, orderBy: createdAt,
            filter: {
              team: { key: { eq: $team } },
              labels: { name: { eqIgnoreCase: $label } },
              state: { type: { nin: ["completed", "canceled"] } }
            }
          ) { nodes { identifier updatedAt } pageInfo { hasNextPage endCursor } }
        }`,
        { team, label, after },
      );
      found.push(...answer.issues.nodes);
      if (!answer.issues.pageInfo.hasNextPage || answer.issues.pageInfo.endCursor === null) break;
      after = answer.issues.pageInfo.endCursor;
    }
    if (found.length >= MAX_TICKETS) {
      this.#options.logger.warn("too many Linear issues have the label; taking the first ones", {
        label,
        taken: MAX_TICKETS,
      });
    }
    // Oldest first, whatever order the pages came in.
    const tickets: TrackedTicket[] = [];
    for (const { identifier, updatedAt } of found.slice(0, MAX_TICKETS)) {
      const seen = this.#seen.get(identifier);
      const ticket = seen?.updated === updatedAt ? seen.ticket : await this.getTicket(identifier);
      if (ticket !== undefined) tickets.push(ticket);
    }
    return tickets;
  }

  async getTicket(externalId: string): Promise<TrackedTicket | undefined> {
    const identifier = this.#identifier(externalId);
    const { issue } = await this.#query<{ issue: Issue | null }>(
      `query Ticket($id: String!) { issue(id: $id) { ${ISSUE} } }`,
      { id: identifier },
      true,
    );
    const { label, team } = this.#options;
    if (
      issue === null ||
      issue.team.key !== team ||
      CLOSED.has(issue.state.type) ||
      !issue.labels.nodes.some(({ name }) => name.toLowerCase() === label.toLowerCase())
    ) {
      return undefined;
    }
    const refusal = this.#refusal(issue);
    const before = this.#seen.get(identifier);
    if (refusal !== undefined) {
      if (before?.refusal !== refusal) {
        this.#options.logger.warn("not taking a Linear issue", {
          issue: identifier,
          reason: refusal,
        });
      }
      this.#seen.set(identifier, { updated: issue.updatedAt, refusal });
      return undefined;
    }
    const ticket: TrackedTicket = {
      externalId: issue.identifier,
      title: issue.title,
      body: (issue.description ?? "").trim(),
      labels: issue.labels.nodes.map(({ name }) => name),
      url: issue.url,
      updatedAt: new Date(issue.updatedAt),
    };
    this.#seen.set(identifier, { updated: issue.updatedAt, ticket });
    return ticket;
  }

  /** Linear's integrations close the issue when a pull request with this line is merged. */
  closes(externalId: string): string {
    return `Closes ${this.#identifier(externalId)}`;
  }

  /** One comment that always says how things are, instead of a new one each time. */
  async reportProgress(
    externalId: string,
    { status, stage, note, link }: TicketProgress,
  ): Promise<void> {
    const identifier = this.#identifier(externalId);
    const at = stage === undefined ? "" : ` (stage \`${stage}\`)`;
    const body = [
      STATUS[status](at),
      ...(note === undefined ? [] : ["", note]),
      ...progressLink(link),
    ].join("\n");
    const [me, { issue }] = await Promise.all([
      this.#viewer(),
      this.#query<{
        issue: {
          id: string;
          state?: { type?: string } | null;
          comments: { nodes: { id: string; body: string; user?: User | null }[] };
        } | null;
      }>(
        `query Comments($id: String!) {
          issue(id: $id) { id state { type } comments(first: 100) { nodes { id body user { id } } } }
        }`,
        { id: identifier },
      ),
    ]);
    if (issue === null) throw new LinearError(`there is no Linear issue ${identifier}`);
    // Only our own comment counts, whatever others write.
    const own = issue.comments.nodes.find(
      (comment) => comment.user?.id === me && OWN.test(comment.body),
    );
    if (own?.body === body) return;
    if (own === undefined) {
      await this.#mutate(
        "commentCreate",
        { input: { issueId: issue.id, body } },
        "CommentCreateInput!",
      );
    } else {
      await this.#mutate("commentUpdate", { id: own.id, input: { body } }, "CommentUpdateInput!");
    }
    if (status === "done" && this.#options.doneState !== undefined) await this.#finish(issue.id);
    // Into work once nightmill starts, from a state not yet started; never back.
    const notStarted = ["triage", "backlog", "unstarted"].includes(issue.state?.type ?? "");
    if ((status === "running" || status === "waiting") && notStarted) await this.#start(issue.id);
  }

  async comment(externalId: string, body: string): Promise<void> {
    const { issue } = await this.#query<{ issue: { id: string } | null }>(
      "query Issue($id: String!) { issue(id: $id) { id } }",
      { id: this.#identifier(externalId) },
    );
    if (issue === null) throw new LinearError(`there is no Linear issue ${externalId}`);
    await this.#mutate(
      "commentCreate",
      { input: { issueId: issue.id, body } },
      "CommentCreateInput!",
    );
  }

  /**
   * Moves the issue into work: to the state named in `progressState`, or else
   * the team's first state of the type `started`, such as In Progress.
   */
  async #start(issueId: string): Promise<void> {
    const named = this.#options.progressState;
    if (named === false) return;
    const { workflowStates } = await this.#query<{
      workflowStates: { nodes: { id: string; name: string; position: number }[] };
    }>(
      named === undefined
        ? `query Started($team: String!) {
            workflowStates(filter: { team: { key: { eq: $team } }, type: { eq: "started" } }) {
              nodes { id name position }
            }
          }`
        : `query States($team: String!, $name: String!) {
            workflowStates(filter: { team: { key: { eq: $team } }, name: { eqIgnoreCase: $name } }) {
              nodes { id name position }
            }
          }`,
      { team: this.#options.team, ...(named === undefined ? {} : { name: named }) },
    );
    const state = [...workflowStates.nodes].sort((a, b) => a.position - b.position)[0];
    if (state === undefined) {
      this.#options.logger.warn("the Linear team has no state to move the issue into work", {
        team: this.#options.team,
        ...(named === undefined ? {} : { state: named }),
      });
      return;
    }
    await this.#mutate(
      "issueUpdate",
      { id: issueId, input: { stateId: state.id } },
      "IssueUpdateInput!",
    );
  }

  /** Moves the issue to the state named in the settings, if the team has one. */
  async #finish(issueId: string): Promise<void> {
    const wanted = this.#options.doneState as string;
    const { workflowStates } = await this.#query<{
      workflowStates: { nodes: { id: string; name: string }[] };
    }>(
      `query States($team: String!, $name: String!) {
        workflowStates(filter: { team: { key: { eq: $team } }, name: { eqIgnoreCase: $name } }) {
          nodes { id name }
        }
      }`,
      { team: this.#options.team, name: wanted },
    );
    const state = workflowStates.nodes[0];
    if (state === undefined) {
      this.#options.logger.warn("the Linear team has no such state", {
        team: this.#options.team,
        state: wanted,
      });
      return;
    }
    await this.#mutate(
      "issueUpdate",
      { id: issueId, input: { stateId: state.id } },
      "IssueUpdateInput!",
    );
  }

  /** Why an issue is no ticket for nightmill, if it is none. */
  #refusal(issue: Issue): string | undefined {
    const label = this.#options.label.toLowerCase();
    const history = [...issue.history.nodes].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    );
    // Who set the label last, and when: from the history, or at the start.
    let setter: User | null | undefined = issue.creator;
    let bot: string | undefined;
    let since = issue.createdAt;
    for (const entry of history) {
      if (entry.addedLabels?.some(({ name }) => name.toLowerCase() === label)) {
        setter = entry.actor;
        bot = entry.botActor ? (entry.botActor.name ?? "an integration") : undefined;
        since = entry.createdAt;
      }
    }
    if (bot !== undefined) return `the label was set by an app (${bot}), not a person`;
    if (!setter?.id) return "nobody known set the label";
    const sinceTime = Date.parse(since);
    for (const entry of history) {
      if (Date.parse(entry.createdAt) <= sinceTime) continue;
      const changed =
        entry.toTitle != null && entry.toTitle !== entry.fromTitle
          ? "title"
          : entry.updatedDescription
            ? "description"
            : undefined;
      if (changed !== undefined && (entry.botActor || entry.actor?.id !== setter.id)) {
        return (
          `${entry.actor?.name ?? entry.botActor?.name ?? "someone"} changed the ${changed} after ` +
          `${setter.name ?? "the person who set the label"} set it; set the label again once you have read it`
        );
      }
    }
    return undefined;
  }

  #viewer(): Promise<string> {
    this.#me ??= this.#query<{ viewer: { id: string } }>("query Me { viewer { id } }").then(
      ({ viewer }) => viewer.id,
      (error) => {
        this.#me = undefined;
        throw error;
      },
    );
    return this.#me;
  }

  #identifier(externalId: string): string {
    if (!IDENTIFIER.test(externalId)) throw new Error(`not a Linear issue: ${externalId}`);
    return externalId;
  }

  async #mutate(
    name: string,
    variables: Record<string, unknown>,
    inputType: string,
  ): Promise<void> {
    const params = "id" in variables ? "$id: String!, $input: " : "$input: ";
    const args = "id" in variables ? "id: $id, input: $input" : "input: $input";
    const { [name]: result } = await this.#query<Record<string, { success: boolean }>>(
      `mutation Change(${params}${inputType}) { ${name}(${args}) { success } }`,
      variables,
    );
    if (!result?.success) throw new LinearError(`Linear did not do ${name}`);
  }

  async #query<T>(
    query: string,
    variables: Record<string, unknown> = {},
    missingIsNull = false,
  ): Promise<T> {
    const token = this.#options.token.reveal();
    const response = await this.#fetch(API, {
      method: "POST",
      headers: {
        // A personal API key goes as it is; an OAuth token as a bearer.
        authorization: token.startsWith("lin_api_") ? token : `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let answer: { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] } = {};
    try {
      answer = JSON.parse(text);
    } catch {}
    const errors = answer.errors ?? [];
    // An issue that does not exist, or that the key may not see.
    if (missingIsNull && errors.some(({ extensions }) => extensions?.code === "ENTITY_NOT_FOUND")) {
      return { issue: null } as T;
    }
    // Linear answers a limit with 400 and the code RATELIMITED, besides 429.
    const ratelimited = errors.some(({ extensions }) => extensions?.code === "RATELIMITED");
    const until = rateLimitedUntil(ratelimited ? 429 : response.status, response.headers);
    if (until !== undefined) {
      throw new RateLimitedError(`Linear asks to wait until ${until.toISOString()}`, until);
    }
    if (!response.ok || errors.length > 0 || answer.data === undefined) {
      const message = errors
        .map(({ message }) => message)
        .filter(Boolean)
        .join("; ");
      throw new LinearError(
        `Linear answered ${response.status}: ${(message || response.statusText || "request failed").slice(0, 500)}`,
      );
    }
    return answer.data;
  }
}
