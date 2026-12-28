import {
  type ChangeRequest,
  type ChangeRequestInput,
  type ChangeRequestState,
  type CheckReport,
  type CheckResults,
  type GitRemote,
  type MergeInput,
  type MergeOutcome,
  type PipelineInput,
  type PipelineRun,
  type RepoRef,
  type RepositoryListing,
  type Review,
  type ReviewComment,
  type ReviewVerdict,
  type ScmHost,
  Secret,
  type WebhookDelivery,
  type WebhookEvent,
  WebhookRefused,
} from "@nightmill/sdk";
import { GitLabApi, type GitLabApiOptions, GitLabError } from "./api.js";
import { readGitLabDelivery } from "./webhook.js";

interface PipelineJson {
  id: number;
  web_url: string;
  status: string;
}
/** GitLab's names for a variable. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const pipelineRun = (pipeline: PipelineJson): PipelineRun => ({
  id: String(pipeline.id),
  url: pipeline.web_url,
  state:
    pipeline.status === "success"
      ? "succeeded"
      : pipeline.status === "failed"
        ? "failed"
        : pipeline.status === "canceled" || pipeline.status === "skipped"
          ? "cancelled"
          : pipeline.status === "running"
            ? "running"
            : "queued",
});

export interface GitLabHostOptions extends GitLabApiOptions {
  /** The secret token of the project's webhook, if it has one. */
  webhookSecret?: () => Promise<Secret>;
}

interface MergeRequestJson {
  iid: number;
  web_url: string;
  state: "opened" | "closed" | "locked" | "merged";
  title: string;
  source_branch: string;
  target_branch: string;
  sha: string;
  author: { username: string } | null;
  source_project_id: number;
  target_project_id: number;
  detailed_merge_status?: string;
  merge_error?: string | null;
}

interface NoteJson {
  id: number;
  body: string;
  system: boolean;
  created_at: string;
  author: { id: number; username: string };
  type: string | null;
  position?: {
    head_sha?: string;
    new_path?: string | null;
    old_path?: string | null;
    new_line?: number | null;
    old_line?: number | null;
  } | null;
}

/** Developer: may push to the repository. */
const DEVELOPER = 30;
const SHA = /^[0-9a-f]{40,64}$/;
/** GitLab cuts a commit status's description at 255 characters. */
const MAX_DESCRIPTION = 255;
const REPORT_STATES = { pending: "pending", passed: "success", failed: "failed" } as const;
const PENDING = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
  "waiting_for_callback",
]);
const FAILED = new Set(["failed", "canceled", "canceling"]);
/** `detailed_merge_status` values that go away by themselves. */
const MERGE_LATER = new Set([
  "checking",
  "unchecked",
  "ci_still_running",
  "approvals_syncing",
  "preparing",
]);
/** System notes that are verdicts. GitLab writes them in English, whatever the user's language. */
const VERDICT_NOTES: Record<string, ReviewVerdict | "unapproved"> = {
  "approved this merge request": "approved",
  "requested changes": "changes_requested",
  "unapproved this merge request": "unapproved",
};

/**
 * GitLab, gitlab.com or self-managed, through an access token: best a
 * project or group access token, whose user is a bot.
 */
export class GitLabHost implements ScmHost {
  readonly #api: GitLabApi;
  readonly #token: Secret;
  readonly #webhookSecret: (() => Promise<Secret>) | undefined;

  constructor(options: GitLabHostOptions) {
    const { webhookSecret, ...api } = options;
    this.#api = new GitLabApi(api);
    this.#token = options.token;
    this.#webhookSecret = webhookSecret;
  }

  async readWebhook(delivery: WebhookDelivery): Promise<WebhookEvent> {
    // Read for each delivery, so that a new secret takes effect at once.
    const secret = await this.#webhookSecret?.().catch(() => undefined);
    if (secret === undefined) throw new WebhookRefused("no webhook secret is set for GitLab");
    return readGitLabDelivery(delivery, secret, this.#api.host);
  }

  get api(): GitLabApi {
    return this.#api;
  }

  async remote(repo: RepoRef): Promise<GitRemote> {
    this.#api.project(repo);
    // Any user name will do with a token; `oauth2` is GitLab's own example.
    const basic = Buffer.from(`oauth2:${this.#token.reveal()}`).toString("base64");
    return {
      url: `${this.#api.web}/${repo.path}.git`,
      headers: { Authorization: new Secret(`Basic ${basic}`) },
    };
  }

  async listRepositories(): Promise<RepositoryListing[]> {
    const projects = await this.#api.list<{
      path_with_namespace: string;
      visibility: string;
      default_branch: string | null;
      archived?: boolean;
    }>("/projects?membership=true&min_access_level=30&archived=false&order_by=path&sort=asc");
    return projects
      .filter((project) => project.default_branch !== null && project.archived !== true)
      .map((project) => ({
        path: project.path_with_namespace,
        private: project.visibility !== "public",
        defaultBranch: project.default_branch as string,
      }));
  }

  async defaultBranch(repo: RepoRef): Promise<string> {
    const project = await this.#api.request<{ default_branch: string | null }>(
      "GET",
      this.#api.project(repo),
    );
    if (project.default_branch === null) throw new Error(`${repo.path} has no branch yet`);
    return project.default_branch;
  }

  async findChangeRequest(repo: RepoRef, head: string): Promise<ChangeRequest | undefined> {
    const query = new URLSearchParams({ state: "opened", source_branch: head });
    const requests = await this.#api.request<MergeRequestJson[]>(
      "GET",
      `${this.#api.project(repo)}/merge_requests?${query}`,
    );
    const own = requests.find(
      (request) =>
        request.source_branch === head && request.source_project_id === request.target_project_id,
    );
    return own === undefined ? undefined : this.#changeRequest(own);
  }

  async openChangeRequest(repo: RepoRef, input: ChangeRequestInput): Promise<ChangeRequest> {
    const request = await this.#api.request<MergeRequestJson>(
      "POST",
      `${this.#api.project(repo)}/merge_requests`,
      {
        source_branch: input.head,
        target_branch: input.base,
        title: input.draft ? `Draft: ${input.title}` : input.title,
        description: input.body,
        allow_collaboration: false,
      },
    );
    return this.#changeRequest(request);
  }

  async listChangeRequests(repo: RepoRef): Promise<ChangeRequest[]> {
    const requests = await this.#api.list<MergeRequestJson>(
      `${this.#api.project(repo)}/merge_requests?state=opened`,
    );
    return requests.map((request) => this.#changeRequest(request));
  }

  /** Pipeline jobs and other services' statuses, the latest of each name. */
  async checks(repo: RepoRef, sha: string): Promise<CheckResults> {
    if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const statuses = await this.#api.list<{
      name: string;
      status: string;
      target_url: string | null;
      description: string | null;
      allow_failure?: boolean;
    }>(`${this.#api.project(repo)}/repository/commits/${sha}/statuses`);
    // Manual jobs wait for a person; they are no result.
    const results = statuses.filter(({ status }) => status !== "manual");
    const failures = results
      .filter(({ status, allow_failure }) => FAILED.has(status) && allow_failure !== true)
      .map(({ name, target_url, description }) => ({
        name,
        ...(target_url ? { url: target_url } : {}),
        ...(description ? { summary: description } : {}),
      }));
    if (results.length === 0) return { state: "none", failures };
    if (results.some(({ status }) => PENDING.has(status))) return { state: "pending", failures };
    return { state: failures.length > 0 ? "failed" : "passed", failures };
  }

  async reportCheck(repo: RepoRef, sha: string, check: CheckReport): Promise<void> {
    if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
    try {
      await this.#api.request("POST", `${this.#api.project(repo)}/statuses/${sha}`, {
        state: REPORT_STATES[check.state],
        name: check.name,
        description: check.description.slice(0, MAX_DESCRIPTION),
        ...(check.url === undefined ? {} : { target_url: check.url }),
      });
    } catch (error) {
      // Reporting the state it already has: nothing to change.
      if (error instanceof GitLabError && /cannot transition status/i.test(error.detail)) return;
      throw error;
    }
  }

  async getChangeRequest(repo: RepoRef, id: string): Promise<ChangeRequest> {
    return this.#changeRequest(await this.#mergeRequest(repo, id));
  }

  async updateChangeRequest(
    repo: RepoRef,
    id: string,
    update: { title?: string; body?: string },
  ): Promise<ChangeRequest> {
    const request = await this.#api.request<MergeRequestJson>(
      "PUT",
      `${this.#api.project(repo)}/merge_requests/${this.#iid(id)}`,
      {
        ...(update.title === undefined ? {} : { title: update.title }),
        ...(update.body === undefined ? {} : { description: update.body }),
      },
    );
    return this.#changeRequest(request);
  }

  /**
   * Whether it becomes a merge commit or a fast-forward is the project's
   * setting; `squash` asks GitLab to squash, if the project lets it.
   */
  async mergeChangeRequest(
    repo: RepoRef,
    id: string,
    { sha, method }: MergeInput,
  ): Promise<MergeOutcome> {
    const request = await this.#mergeRequest(repo, id);
    if (request.state !== "opened") {
      return { merged: false, reason: `the merge request is ${request.state}`, retry: false };
    }
    if (request.sha !== sha) {
      return { merged: false, reason: "the merge request has new commits", retry: false };
    }
    const status = request.detailed_merge_status;
    if (status !== undefined && status !== "mergeable") {
      return {
        merged: false,
        reason: `GitLab says: ${status.replaceAll("_", " ")}`,
        retry: MERGE_LATER.has(status),
      };
    }
    try {
      await this.#api.request(
        "PUT",
        `${this.#api.project(repo)}/merge_requests/${request.iid}/merge`,
        { sha, squash: method === "squash", should_remove_source_branch: false },
      );
      return { merged: true };
    } catch (error) {
      if (
        !(error instanceof GitLabError) ||
        ![401, 403, 405, 406, 409, 422].includes(error.status)
      ) {
        throw error;
      }
      return { merged: false, reason: `GitLab says: ${error.detail}`, retry: false };
    }
  }

  /**
   * GitLab has no reviews like GitHub's, so they are made from the notes:
   * approvals and requested changes, and every comment as a review that only
   * comments. Each is on the commit the merge request had when it was made.
   */
  async listReviews(repo: RepoRef, id: string): Promise<Review[]> {
    const iid = this.#iid(id);
    const path = `${this.#api.project(repo)}/merge_requests/${iid}`;
    const [notes, versions, me] = await Promise.all([
      this.#api.list<NoteJson>(`${path}/notes?sort=asc&order_by=created_at`),
      this.#api.list<{ head_commit_sha: string; created_at: string }>(`${path}/versions`),
      this.#api.me(),
    ]);
    const pushes = versions
      .map((version) => ({ sha: version.head_commit_sha, at: Date.parse(version.created_at) }))
      .sort((a, b) => a.at - b.at);
    const commitAt = (time: number) => pushes.filter(({ at }) => at <= time).at(-1)?.sha ?? "";

    const reviews: Review[] = [];
    for (const note of notes) {
      // nightmill's own comments are not reviews.
      if (note.author.id === me.id) continue;
      const at = Date.parse(note.created_at);
      const base = {
        id: String(note.id),
        author: note.author.username,
        canWrite: false,
        submittedAt: new Date(at),
      };
      if (note.system) {
        const verdict = VERDICT_NOTES[note.body.trim().toLowerCase()];
        if (verdict === "unapproved") {
          // Withdraws the approvals this person gave before.
          for (let index = reviews.length - 1; index >= 0; index--) {
            const earlier = reviews[index] as Review;
            if (earlier.author === base.author && earlier.verdict === "approved")
              reviews.splice(index, 1);
          }
        } else if (verdict !== undefined) {
          reviews.push({ ...base, verdict, body: "", commitSha: commitAt(at), comments: [] });
        }
        continue;
      }
      const position = note.type === "DiffNote" ? note.position : undefined;
      const file = position?.new_path ?? position?.old_path ?? undefined;
      const line = position?.new_line ?? position?.old_line ?? undefined;
      const comment: ReviewComment = {
        author: note.author.username,
        body: note.body,
        ...(file ? { path: file } : {}),
        ...(line ? { line } : {}),
        url: `${this.#api.web}/${repo.path}/-/merge_requests/${iid}#note_${note.id}`,
      };
      reviews.push({
        ...base,
        verdict: "commented",
        body: file ? "" : note.body,
        commitSha:
          position?.head_sha && SHA.test(position.head_sha) ? position.head_sha : commitAt(at),
        comments: file ? [comment] : [],
      });
    }
    const authors = new Map<string, number>();
    for (const note of notes) authors.set(note.author.username, note.author.id);
    const writers = new Set<string>();
    for (const [username, userId] of authors) {
      if ((await this.#api.role(repo, userId)) >= DEVELOPER) writers.add(username);
    }
    return reviews.map((review) => ({ ...review, canWrite: writers.has(review.author) }));
  }

  /** A new pipeline of the ref, with the inputs as variables (GitLab has one pipeline per ref). */
  async startPipeline(repo: RepoRef, input: PipelineInput): Promise<PipelineRun> {
    if (input.workflow !== undefined) {
      throw new Error("GitLab runs the pipeline of a ref: leave out workflow, and pass variables");
    }
    const variables = Object.entries(input.inputs).map(([key, value]) => {
      if (!VARIABLE.test(key)) throw new Error(`not a GitLab variable name: ${key}`);
      return { key, value, variable_type: "env_var" };
    });
    return pipelineRun(
      await this.#api.request<PipelineJson>("POST", `${this.#api.project(repo)}/pipeline`, {
        ref: input.ref,
        variables,
      }),
    );
  }

  async pipeline(repo: RepoRef, id: string): Promise<PipelineRun> {
    if (!/^[0-9]+$/.test(id)) throw new Error(`not a pipeline: ${id}`);
    return pipelineRun(
      await this.#api.request<PipelineJson>("GET", `${this.#api.project(repo)}/pipelines/${id}`),
    );
  }

  async comment(repo: RepoRef, id: string, body: string): Promise<void> {
    await this.#api.request(
      "POST",
      `${this.#api.project(repo)}/merge_requests/${this.#iid(id)}/notes`,
      { body },
    );
  }

  #mergeRequest(repo: RepoRef, id: string): Promise<MergeRequestJson> {
    return this.#api.request<MergeRequestJson>(
      "GET",
      `${this.#api.project(repo)}/merge_requests/${this.#iid(id)}`,
    );
  }

  #iid(id: string): number {
    const iid = Number(id);
    if (!/^[1-9]\d{0,9}$/.test(id) || !Number.isSafeInteger(iid)) {
      throw new Error(`not a merge request: ${id}`);
    }
    return iid;
  }

  #changeRequest(request: MergeRequestJson): ChangeRequest {
    const state: ChangeRequestState =
      request.state === "merged" ? "merged" : request.state === "opened" ? "open" : "closed";
    return {
      id: String(request.iid),
      number: request.iid,
      url: request.web_url,
      state,
      title: request.title,
      head: request.source_branch,
      base: request.target_branch,
      headSha: request.sha,
      author: request.author?.username ?? "ghost",
      fromFork: request.source_project_id !== request.target_project_id,
    };
  }
}
