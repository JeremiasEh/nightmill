import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import {
  type ChangeRequest,
  type ChangeRequestInput,
  type ChangeRequestState,
  type CheckReport,
  type CheckResults,
  type GitRemote,
  type RepoRef,
  type Review,
  type ReviewComment,
  type ReviewVerdict,
  type ScmHost,
  Secret,
} from "@nightmill/sdk";

export interface GitHubAppOptions {
  /** The app's id or client id, the issuer of its tokens. */
  appId: string;
  privateKey: Secret;
  /** `https://api.github.com`, or `https://<host>/api/v3` for GitHub Enterprise Server. */
  apiUrl: string;
  /** Host of repositories and of git, such as `github.com`. */
  host: string;
  /** For tests: the clock. */
  now?: () => number;
}

/** The host answered with an error. Never contains credentials. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`GitHub: ${message} (HTTP ${status})`);
    this.name = "GitHubError";
  }
}

/**
 * What nightmill needs, and nothing more. No `workflows`: a run's commits
 * cannot change CI, because GitHub refuses the push.
 */
const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" };
/**
 * Asked for separately and only when needed: GitHub refuses a token with a
 * permission that the app does not have, and most projects do not need these.
 */
const CHECKS_PERMISSIONS = { checks: "read", statuses: "read" };
const REPORT_PERMISSIONS = { statuses: "write" };
type Permissions = Record<string, string>;

const REPORT_STATES = { pending: "pending", passed: "success", failed: "failure" };
/** GitHub refuses longer ones. */
const MAX_DESCRIPTION = 140;

const FAILED = new Set(["failure", "timed_out", "error"]);

const VERDICTS: Record<string, ReviewVerdict> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
};

const MAX_PAGES = 20;
const PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/**
 * GitHub through a GitHub App. Installation tokens are made per repository,
 * with only the permissions above, and kept until shortly before they expire.
 */
export class GitHubAppHost implements ScmHost {
  readonly #options: GitHubAppOptions;
  readonly #key: KeyObject;
  readonly #tokens = new Map<string, { token: Secret; expiresAt: number }>();
  readonly #now: () => number;

  constructor(options: GitHubAppOptions) {
    this.#options = { ...options, apiUrl: options.apiUrl.replace(/\/+$/, "") };
    this.#key = createPrivateKey(options.privateKey.reveal());
    this.#now = options.now ?? Date.now;
  }

  #repo(repo: RepoRef): { owner: string; name: string } {
    if (repo.host !== this.#options.host) {
      throw new Error(`this GitHub host serves ${this.#options.host}, not ${repo.host}`);
    }
    if (!PATH.test(repo.path)) throw new Error(`not a GitHub repository path: ${repo.path}`);
    const [owner, name] = repo.path.split("/") as [string, string];
    return { owner, name };
  }

  /** A JWT that identifies the app, valid for a few minutes. */
  #appToken(): string {
    const seconds = Math.floor(this.#now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(
      JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: this.#options.appId }),
    );
    const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(this.#key);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  async #request<T>(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
  ): Promise<{ data: T; next: string | undefined }> {
    const url =
      path.startsWith("https://") || path.startsWith("http://")
        ? path
        : `${this.#options.apiUrl}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: auth,
        "x-github-api-version": "2022-11-28",
        "user-agent": "nightmill",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    const text = await response.text();
    if (!response.ok) {
      let message = response.statusText || "request failed";
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {}
      throw new GitHubError(response.status, `${method} ${path.split("?")[0]}: ${message}`);
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    return { data: (text === "" ? undefined : JSON.parse(text)) as T, next };
  }

  #tokenKey({ path }: RepoRef, permissions: Permissions): string {
    return `${path.toLowerCase()} ${JSON.stringify(permissions)}`;
  }

  /** An installation token for one repository. */
  async #token(repo: RepoRef, permissions: Permissions = TOKEN_PERMISSIONS): Promise<Secret> {
    const { owner, name } = this.#repo(repo);
    const key = this.#tokenKey(repo, permissions);
    const cached = this.#tokens.get(key);
    if (cached && cached.expiresAt - this.#now() > 5 * 60_000) return cached.token;

    const app = `Bearer ${this.#appToken()}`;
    const installation = await this.#request<{ id: number }>(
      "GET",
      `/repos/${owner}/${name}/installation`,
      app,
    );
    const { data } = await this.#request<{ token: string; expires_at: string }>(
      "POST",
      `/app/installations/${installation.data.id}/access_tokens`,
      app,
      { repositories: [name], permissions },
    ).catch((error: unknown) => {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
      const wanted = Object.entries(permissions).map(([what, access]) => `${what}: ${access}`);
      throw new Error(`the GitHub App needs these permissions: ${wanted.join(", ")}`);
    });
    const token = new Secret(data.token);
    this.#tokens.set(key, { token, expiresAt: Date.parse(data.expires_at) });
    return token;
  }

  async #api<T>(repo: RepoRef, method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.#token(repo);
    return (await this.#request<T>(method, path, `token ${token.reveal()}`, body)).data;
  }

  /** All pages of a list. */
  async #list<T>(
    repo: RepoRef,
    path: string,
    {
      permissions = TOKEN_PERMISSIONS,
      items: itemsOf = (data) => data as T[],
    }: {
      permissions?: Permissions /** Where a page has its items. */;
      items?: (data: unknown) => T[];
    } = {},
  ): Promise<T[]> {
    const token = await this.#token(repo, permissions);
    const items: T[] = [];
    let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; next !== undefined; page++) {
      if (page === MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages at ${path}`);
      // Follow only links to the same API.
      if (next.startsWith("http") && !next.startsWith(`${this.#options.apiUrl}/`)) {
        throw new Error("GitHub sent a pagination link to another host");
      }
      const result: { data: unknown; next: string | undefined } = await this.#request<unknown>(
        "GET",
        next,
        `token ${token.reveal()}`,
      );
      items.push(...itemsOf(result.data));
      next = result.next;
    }
    return items;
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
    const { owner, name } = this.#repo(repo);
    const token = await this.#token(repo);
    const cached = this.#tokens.get(this.#tokenKey(repo, TOKEN_PERMISSIONS));
    const basic = Buffer.from(`x-access-token:${token.reveal()}`).toString("base64");
    return {
      url: `https://${this.#options.host}/${owner}/${name}.git`,
      headers: { Authorization: new Secret(`Basic ${basic}`) },
      ...(cached ? { expiresAt: new Date(cached.expiresAt) } : {}),
    };
  }

  async defaultBranch(repo: RepoRef): Promise<string> {
    const { owner, name } = this.#repo(repo);
    return (await this.#api<{ default_branch: string }>(repo, "GET", `/repos/${owner}/${name}`))
      .default_branch;
  }

  async findChangeRequest(repo: RepoRef, head: string): Promise<ChangeRequest | undefined> {
    const { owner, name } = this.#repo(repo);
    const query = new URLSearchParams({ head: `${owner}:${head}`, state: "open" });
    const pulls = await this.#api<PullJson[]>(
      repo,
      "GET",
      `/repos/${owner}/${name}/pulls?${query}`,
    );
    const pull = pulls.find((candidate) => candidate.head.ref === head);
    return pull === undefined ? undefined : this.#changeRequest(pull);
  }

  async openChangeRequest(repo: RepoRef, input: ChangeRequestInput): Promise<ChangeRequest> {
    const { owner, name } = this.#repo(repo);
    const pull = await this.#api<PullJson>(repo, "POST", `/repos/${owner}/${name}/pulls`, {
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
    const { owner, name } = this.#repo(repo);
    const pulls = await this.#list<PullJson>(repo, `/repos/${owner}/${name}/pulls?state=open`);
    return pulls.map((pull) => this.#changeRequest(pull));
  }

  /** GitHub has two kinds: check runs, such as Actions, and the older commit statuses. */
  async checks(repo: RepoRef, sha: string): Promise<CheckResults> {
    const { owner, name } = this.#repo(repo);
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const commit = `/repos/${owner}/${name}/commits/${sha}`;
    const permissions = CHECKS_PERMISSIONS;
    const [runs, statuses] = await Promise.all([
      this.#list<{
        name: string;
        status: string;
        conclusion: string | null;
        html_url: string | null;
        output: { title: string | null; summary: string | null } | null;
      }>(repo, `${commit}/check-runs`, {
        permissions,
        items: (data) => (data as { check_runs: never[] }).check_runs,
      }),
      this.#list<{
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
    const { owner, name } = this.#repo(repo);
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const token = await this.#token(repo, REPORT_PERMISSIONS);
    const path = `/repos/${owner}/${name}/statuses/${sha}`;
    await this.#request("POST", path, `token ${token.reveal()}`, {
      state: REPORT_STATES[check.state],
      context: check.name,
      description: check.description.slice(0, MAX_DESCRIPTION),
      ...(check.url === undefined ? {} : { target_url: check.url }),
    });
  }

  async getChangeRequest(repo: RepoRef, id: string): Promise<ChangeRequest> {
    const { owner, name } = this.#repo(repo);
    return this.#changeRequest(
      await this.#api<PullJson>(repo, "GET", `/repos/${owner}/${name}/pulls/${this.#number(id)}`),
    );
  }

  async updateChangeRequest(
    repo: RepoRef,
    id: string,
    update: { title?: string; body?: string },
  ): Promise<ChangeRequest> {
    const { owner, name } = this.#repo(repo);
    return this.#changeRequest(
      await this.#api<PullJson>(
        repo,
        "PATCH",
        `/repos/${owner}/${name}/pulls/${this.#number(id)}`,
        update,
      ),
    );
  }

  /** Whether a user may push to the repository. */
  async #canWrite(repo: RepoRef, login: string): Promise<boolean> {
    const { owner, name } = this.#repo(repo);
    try {
      const { permission } = await this.#api<{ permission: string }>(
        repo,
        "GET",
        `/repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return permission === "admin" || permission === "write";
    } catch (error) {
      // Not a user GitHub knows for this repository, such as another app.
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }

  async listReviews(repo: RepoRef, id: string): Promise<Review[]> {
    const { owner, name } = this.#repo(repo);
    const number = this.#number(id);
    const [reviews, comments] = await Promise.all([
      this.#list<{
        id: number;
        user: { login: string } | null;
        state: string;
        body: string | null;
        commit_id: string;
        submitted_at: string | null;
      }>(repo, `/repos/${owner}/${name}/pulls/${number}/reviews`),
      this.#list<{
        pull_request_review_id: number | null;
        user: { login: string } | null;
        body: string;
        path: string;
        line: number | null;
        original_line: number | null;
        html_url: string;
      }>(repo, `/repos/${owner}/${name}/pulls/${number}/comments`),
    ]);
    const submitted = reviews.filter(
      (review) => VERDICTS[review.state] !== undefined && review.submitted_at !== null,
    );
    const logins = [...new Set(submitted.flatMap((review) => review.user?.login ?? []))];
    const writers = new Set<string>();
    for (const login of logins) if (await this.#canWrite(repo, login)) writers.add(login);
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
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());
  }

  async comment(repo: RepoRef, id: string, body: string): Promise<void> {
    const { owner, name } = this.#repo(repo);
    await this.#api(repo, "POST", `/repos/${owner}/${name}/issues/${this.#number(id)}/comments`, {
      body,
    });
  }
}
