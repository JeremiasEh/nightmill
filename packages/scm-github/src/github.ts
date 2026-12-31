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
import { GitHubApp, type GitHubAppOptions, GitHubError } from "./app.js";
import { readGitHubDelivery } from "./webhook.js";

/**
 * Asked for separately and only when needed: GitHub refuses a token with a
 * permission that the app does not have, and most projects do not need these.
 */
const CHECKS_PERMISSIONS = { checks: "read", statuses: "read" };
const REPORT_PERMISSIONS = { statuses: "write" };
/** Starting workflows: the app needs "Actions: Read and write", given by an owner. */
const PIPELINE_PERMISSIONS = { actions: "write" };
/** A workflow by its file name in `.github/workflows`, or its number. */
const WORKFLOW = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml|[0-9]+)$/;

interface WorkflowRunJson {
  id: number;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
}

const pipelineRun = (run: WorkflowRunJson): PipelineRun => ({
  id: String(run.id),
  url: run.html_url,
  state:
    run.status !== "completed"
      ? run.status === "in_progress"
        ? "running"
        : "queued"
      : run.conclusion === "success"
        ? "succeeded"
        : run.conclusion === "cancelled"
          ? "cancelled"
          : "failed",
});

const REPORT_STATES = { pending: "pending", passed: "success", failed: "failure" };
/** GitHub refuses longer ones. */
const MAX_DESCRIPTION = 140;

/** Not allowed, the head has moved, not as the repository wants it. */
const MERGE_REFUSED = new Set([403, 405, 409, 422]);
/** What GitHub says if the same request may work a little later. */
const MERGE_LATER = /try the merge again|required status check/i;

const FAILED = new Set(["failure", "timed_out", "error"]);

const VERDICTS: Record<string, ReviewVerdict> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
};

interface PullJson {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  title: string;
  user: { login: string } | null;
  /** The repository is null if the fork was deleted. */
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
}

/** GitHub as SCM host, through a GitHub App. */
export class GitHubAppHost implements ScmHost {
  readonly #app: GitHubApp;
  readonly #host: string;
  readonly #webhookSecret: (() => Promise<Secret>) | undefined;

  constructor(options: GitHubAppOptions & { webhookSecret?: () => Promise<Secret> }) {
    const { webhookSecret, ...app } = options;
    this.#app = new GitHubApp(app);
    this.#host = app.host;
    this.#webhookSecret = webhookSecret;
  }

  async readWebhook(delivery: WebhookDelivery): Promise<WebhookEvent> {
    // Read for each delivery, so that a new secret takes effect at once.
    const secret = await this.#webhookSecret?.().catch(() => undefined);
    if (secret === undefined) throw new WebhookRefused("no webhook secret is set for GitHub");
    return readGitHubDelivery(delivery, secret, this.#host);
  }

  #changeRequest(pull: PullJson): ChangeRequest {
    const state: ChangeRequestState =
      pull.merged_at !== null ? "merged" : pull.state === "open" ? "open" : "closed";
    return {
      id: String(pull.number),
      number: pull.number,
      url: pull.html_url,
      state,
      title: pull.title,
      head: pull.head.ref,
      base: pull.base.ref,
      headSha: pull.head.sha,
      author: pull.user?.login ?? "ghost",
      fromFork: pull.head.repo?.full_name !== pull.base.repo.full_name,
    };
  }

  #number(id: string): number {
    const number = Number(id);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`not a pull request: ${id}`);
    return number;
  }

  async remote(repo: RepoRef): Promise<GitRemote> {
    const { owner, name } = this.#app.repo(repo);
    const token = await this.#app.token(repo);
    const expiresAt = this.#app.tokenExpiry(repo);
    const basic = Buffer.from(`x-access-token:${token.reveal()}`).toString("base64");
    return {
      url: `https://${repo.host}/${owner}/${name}.git`,
      headers: { Authorization: new Secret(`Basic ${basic}`) },
      ...(expiresAt && { expiresAt }),
    };
  }

  listRepositories(): Promise<RepositoryListing[]> {
    return this.#app.repositories();
  }

  async defaultBranch(repo: RepoRef): Promise<string> {
    const { owner, name } = this.#app.repo(repo);
    return (await this.#app.api<{ default_branch: string }>(repo, "GET", `/repos/${owner}/${name}`))
      .default_branch;
  }

  async findChangeRequest(repo: RepoRef, head: string): Promise<ChangeRequest | undefined> {
    const { owner, name } = this.#app.repo(repo);
    const query = new URLSearchParams({ head: `${owner}:${head}`, state: "open" });
    const pulls = await this.#app.api<PullJson[]>(
      repo,
      "GET",
      `/repos/${owner}/${name}/pulls?${query}`,
    );
    const pull = pulls.find((candidate) => candidate.head.ref === head);
    return pull === undefined ? undefined : this.#changeRequest(pull);
  }

  async openChangeRequest(repo: RepoRef, input: ChangeRequestInput): Promise<ChangeRequest> {
    const { owner, name } = this.#app.repo(repo);
    const pull = await this.#app.api<PullJson>(repo, "POST", `/repos/${owner}/${name}/pulls`, {
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
      draft: input.draft ?? false,
      maintainer_can_modify: false,
    });
    return this.#changeRequest(pull);
  }

  async listChangeRequests(repo: RepoRef): Promise<ChangeRequest[]> {
    const { owner, name } = this.#app.repo(repo);
    const pulls = await this.#app.list<PullJson>(repo, `/repos/${owner}/${name}/pulls?state=open`);
    return pulls.map((pull) => this.#changeRequest(pull));
  }

  /** GitHub has two kinds: check runs, such as Actions, and the older commit statuses. */
  async checks(repo: RepoRef, sha: string): Promise<CheckResults> {
    const { owner, name } = this.#app.repo(repo);
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const commit = `/repos/${owner}/${name}/commits/${sha}`;
    const permissions = CHECKS_PERMISSIONS;
    const [runs, statuses] = await Promise.all([
      this.#app.list<{
        name: string;
        status: string;
        conclusion: string | null;
        html_url: string | null;
        output: { title: string | null; summary: string | null } | null;
      }>(repo, `${commit}/check-runs`, {
        permissions,
        items: (data) => (data as { check_runs: never[] }).check_runs,
      }),
      this.#app.list<{
        context: string;
        state: string;
        target_url: string | null;
        description: string | null;
      }>(repo, `${commit}/status`, {
        permissions,
        items: (data) => (data as { statuses: never[] }).statuses,
      }),
    ]);
    const results = [
      ...runs.map((run) => ({
        name: run.name,
        state: run.status === "completed" ? (run.conclusion ?? "failure") : "pending",
        url: run.html_url,
        summary: [run.output?.title, run.output?.summary].filter(Boolean).join("\n"),
      })),
      ...statuses.map((status) => ({
        name: status.context,
        state: status.state,
        url: status.target_url,
        summary: status.description ?? "",
      })),
    ];
    const failures = results
      .filter(({ state }) => FAILED.has(state))
      .map(({ name, url, summary }) => ({
        name,
        ...(url ? { url } : {}),
        ...(summary === "" ? {} : { summary }),
      }));
    if (results.length === 0) return { state: "none", failures };
    if (results.some(({ state }) => state === "pending")) return { state: "pending", failures };
    return { state: failures.length > 0 ? "failed" : "passed", failures };
  }

  async reportCheck(repo: RepoRef, sha: string, check: CheckReport): Promise<void> {
    const { owner, name } = this.#app.repo(repo);
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const body = {
      state: REPORT_STATES[check.state],
      context: check.name,
      description: check.description.slice(0, MAX_DESCRIPTION),
      ...(check.url === undefined ? {} : { target_url: check.url }),
    };
    const path = `/repos/${owner}/${name}/statuses/${sha}`;
    await this.#app.api(repo, "POST", path, body, REPORT_PERMISSIONS);
  }

  async getChangeRequest(repo: RepoRef, id: string): Promise<ChangeRequest> {
    const { owner, name } = this.#app.repo(repo);
    return this.#changeRequest(
      await this.#app.api<PullJson>(
        repo,
        "GET",
        `/repos/${owner}/${name}/pulls/${this.#number(id)}`,
      ),
    );
  }

  async updateChangeRequest(
    repo: RepoRef,
    id: string,
    update: { title?: string; body?: string },
  ): Promise<ChangeRequest> {
    const { owner, name } = this.#app.repo(repo);
    return this.#changeRequest(
      await this.#app.api<PullJson>(
        repo,
        "PATCH",
        `/repos/${owner}/${name}/pulls/${this.#number(id)}`,
        update,
      ),
    );
  }

  async mergeChangeRequest(
    repo: RepoRef,
    id: string,
    { sha, method }: MergeInput,
  ): Promise<MergeOutcome> {
    const { owner, name } = this.#app.repo(repo);
    const path = `/repos/${owner}/${name}/pulls/${this.#number(id)}/merge`;
    try {
      await this.#app.api(repo, "PUT", path, { sha, merge_method: method });
      return { merged: true };
    } catch (error) {
      if (!(error instanceof GitHubError) || !MERGE_REFUSED.has(error.status)) throw error;
      const reason = error.detail;
      return { merged: false, reason: `GitHub says: ${reason}`, retry: MERGE_LATER.test(reason) };
    }
  }

  async listReviews(repo: RepoRef, id: string): Promise<Review[]> {
    const { owner, name } = this.#app.repo(repo);
    const number = this.#number(id);
    const [reviews, comments, conversation] = await Promise.all([
      this.#app.list<{
        id: number;
        user: { login: string } | null;
        state: string;
        body: string | null;
        commit_id: string;
        submitted_at: string | null;
      }>(repo, `/repos/${owner}/${name}/pulls/${number}/reviews`),
      this.#app.list<{
        pull_request_review_id: number | null;
        user: { login: string } | null;
        body: string;
        path: string;
        line: number | null;
        original_line: number | null;
        html_url: string;
      }>(repo, `/repos/${owner}/${name}/pulls/${number}/comments`),
      // The conversation's own comments, which are no review: for `/nightmill` and the like.
      this.#app.list<{
        id: number;
        user: { login: string; type?: string } | null;
        body: string | null;
        created_at: string;
      }>(repo, `/repos/${owner}/${name}/issues/${number}/comments`),
    ]);
    const submitted = reviews.filter(
      (review) => VERDICTS[review.state] !== undefined && review.submitted_at !== null,
    );
    // Not nightmill's own, nor other apps'.
    const said = conversation.filter(({ user }) => user !== null && user.type !== "Bot");
    const logins = [
      ...new Set([
        ...submitted.flatMap((review) => review.user?.login ?? []),
        ...said.flatMap(({ user }) => user?.login ?? []),
      ]),
    ];
    const writers = new Set<string>();
    for (const login of logins) if (await this.#app.canWrite(repo, login)) writers.add(login);
    return submitted
      .map((review) => ({
        id: String(review.id),
        author: review.user?.login ?? "ghost",
        canWrite: review.user !== null && writers.has(review.user.login),
        verdict: VERDICTS[review.state] as ReviewVerdict,
        body: review.body ?? "",
        commitSha: review.commit_id,
        submittedAt: new Date(review.submitted_at as string),
        comments: comments
          .filter((comment) => comment.pull_request_review_id === review.id)
          .map((comment): ReviewComment => {
            const line = comment.line ?? comment.original_line;
            return {
              author: comment.user?.login ?? "ghost",
              body: comment.body,
              path: comment.path,
              ...(line === null ? {} : { line }),
              url: comment.html_url,
            };
          }),
      }))
      .concat(
        said.map(({ id: commentId, user, body, created_at }) => ({
          id: `comment-${commentId}`,
          author: user?.login ?? "ghost",
          canWrite: user !== null && writers.has(user.login),
          verdict: "commented" as const,
          body: body ?? "",
          // Not about a commit: it never decides a gate, only says something.
          commitSha: "",
          submittedAt: new Date(created_at),
          comments: [],
        })),
      )
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());
  }

  /**
   * Dispatches a workflow (it needs `on: workflow_dispatch`) and finds its
   * run: GitHub names it in the answer, or, where it does not, it is the
   * newest run of that workflow at the ref started since.
   */
  async startPipeline(repo: RepoRef, input: PipelineInput): Promise<PipelineRun> {
    const { owner, name } = this.#app.repo(repo);
    const workflow = input.workflow ?? "";
    if (!WORKFLOW.test(workflow)) {
      throw new Error(`not a workflow of .github/workflows: ${JSON.stringify(workflow)}`);
    }
    const base = `/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(workflow)}`;
    const since = Date.now() - 5_000;
    const answer = await this.#apiForPipelines<{ workflow_run_id?: number } | undefined>(
      repo,
      "POST",
      `${base}/dispatches`,
      { ref: input.ref, inputs: input.inputs, return_run_details: true },
    );
    if (answer?.workflow_run_id !== undefined) {
      return this.pipeline(repo, String(answer.workflow_run_id));
    }
    const query = `?event=workflow_dispatch&branch=${encodeURIComponent(input.ref)}&per_page=10`;
    for (let attempt = 0; attempt < 10; attempt++) {
      const { workflow_runs: runs } = await this.#apiForPipelines<{
        workflow_runs: WorkflowRunJson[];
      }>(repo, "GET", `${base}/runs${query}`);
      const started = runs
        .filter((run) => Date.parse(run.created_at) >= since)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (started !== undefined) return pipelineRun(started);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    throw new Error(`GitHub started ${workflow} at ${input.ref}, but shows no run of it`);
  }

  async pipeline(repo: RepoRef, id: string): Promise<PipelineRun> {
    const { owner, name } = this.#app.repo(repo);
    if (!/^[0-9]+$/.test(id)) throw new Error(`not a workflow run: ${id}`);
    return pipelineRun(
      await this.#apiForPipelines<WorkflowRunJson>(
        repo,
        "GET",
        `/repos/${owner}/${name}/actions/runs/${id}`,
      ),
    );
  }

  /** Says what to do when the app may not start workflows. */
  async #apiForPipelines<T>(repo: RepoRef, method: string, path: string, body?: unknown) {
    try {
      return await this.#app.api<T>(repo, method, path, body, PIPELINE_PERMISSIONS);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 403 || error.status === 422)) {
        if (/permission|not accessible|actions/i.test(error.message)) {
          throw new Error(
            'the GitHub App may not start workflows: give it "Actions: Read and write" ' +
              `(GitHub → Settings → Developer settings → GitHub Apps), then accept it (${error.message})`,
          );
        }
      }
      throw error;
    }
  }

  async comment(repo: RepoRef, id: string, body: string): Promise<void> {
    const { owner, name } = this.#app.repo(repo);
    await this.#app.api(
      repo,
      "POST",
      `/repos/${owner}/${name}/issues/${this.#number(id)}/comments`,
      {
        body,
      },
    );
  }
}
