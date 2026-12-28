import { createHash } from "node:crypto";
import {
  type ChangeRequest,
  type ChangeRequestInput,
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
  type ReviewVerdict,
  type ScmHost,
  Secret,
  type WebhookDelivery,
  type WebhookEvent,
  WebhookRefused,
} from "@nightmill/sdk";
import { BITBUCKET_HOST, BitbucketApi, type BitbucketApiOptions, BitbucketError } from "./api.js";
import { readBitbucketDelivery } from "./webhook.js";

interface PipelineJson {
  uuid: string;
  build_number: number;
  state: { name: string; result?: { name: string } };
}
/** Bitbucket's names for a variable. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A custom pipeline's name in bitbucket-pipelines.yml. */
const CUSTOM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface BitbucketHostOptions extends BitbucketApiOptions {
  /** The secret of the repository's webhook, if it has one. */
  webhookSecret?: () => Promise<Secret>;
}

interface UserJson {
  display_name?: string;
  nickname?: string;
  account_id?: string;
  uuid?: string;
}

interface PullRequestJson {
  id: number;
  title: string;
  description?: string;
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  source: {
    branch: { name: string };
    commit: { hash: string } | null;
    repository?: { full_name: string };
  };
  destination: { branch: { name: string }; repository?: { full_name: string } };
  author?: UserJson | null;
  links: { html: { href: string } };
  participants?: {
    user: UserJson;
    approved?: boolean;
    state?: "approved" | "changes_requested" | null;
    participated_on?: string | null;
  }[];
}

interface CommentJson {
  id: number;
  content: { raw: string };
  user: UserJson;
  created_on: string;
  deleted?: boolean;
  inline?: { path: string; to?: number | null; from?: number | null } | null;
  links?: { html?: { href?: string } };
}

const SHA = /^[0-9a-f]{40,64}$/;
const SHORT_SHA = /^[0-9a-f]{7,64}$/;
/** Bitbucket keeps a build status's key to 40 characters. */
const MAX_KEY = 40;
const MAX_DESCRIPTION = 255;
const REPORT_STATES = { pending: "INPROGRESS", passed: "SUCCESSFUL", failed: "FAILED" } as const;
const STRATEGIES = { merge: "merge_commit", squash: "squash", rebase: "rebase_merge" } as const;

const name = (user: UserJson | null | undefined) =>
  user?.nickname || user?.display_name || "unknown";

/** A status key for a check: its name, if short and simple enough, or a digest of it. */
export function checkKey(check: string): string {
  const slug = check.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return slug.length <= MAX_KEY
    ? slug
    : `${slug.slice(0, MAX_KEY - 13)}-${createHash("sha256").update(check).digest("hex").slice(0, 12)}`;
}

/**
 * Bitbucket Cloud, through an access token of a repository, project or
 * workspace, whose user is a bot.
 */
export class BitbucketHost implements ScmHost {
  readonly #api: BitbucketApi;
  readonly #token: Secret;
  readonly #webhookSecret: (() => Promise<Secret>) | undefined;
  /** Full commit ids, by the short ones Bitbucket gives in pull requests. */
  readonly #commits = new Map<string, Promise<string>>();
  #me: Promise<string | undefined> | undefined;

  constructor(options: BitbucketHostOptions) {
    const { webhookSecret, ...api } = options;
    this.#api = new BitbucketApi(api);
    this.#token = options.token;
    this.#webhookSecret = webhookSecret;
  }

  async readWebhook(delivery: WebhookDelivery): Promise<WebhookEvent> {
    // Read for each delivery, so that a new secret takes effect at once.
    const secret = await this.#webhookSecret?.().catch(() => undefined);
    if (secret === undefined) throw new WebhookRefused("no webhook secret is set for Bitbucket");
    return readBitbucketDelivery(delivery, secret);
  }

  async remote(repo: RepoRef): Promise<GitRemote> {
    this.#api.repository(repo);
    // Bitbucket's user name for access tokens.
    const basic = Buffer.from(`x-token-auth:${this.#token.reveal()}`).toString("base64");
    return {
      url: `https://${BITBUCKET_HOST}/${repo.path}.git`,
      headers: { Authorization: new Secret(`Basic ${basic}`) },
    };
  }

  async listRepositories(): Promise<RepositoryListing[]> {
    const repositories = await this.#api.list<{
      full_name: string;
      is_private: boolean;
      mainbranch?: { name: string } | null;
    }>("/repositories?role=contributor&sort=full_name");
    return repositories
      .filter((repository) => repository.mainbranch?.name)
      .map((repository) => ({
        path: repository.full_name,
        private: repository.is_private,
        defaultBranch: repository.mainbranch?.name as string,
      }));
  }

  async defaultBranch(repo: RepoRef): Promise<string> {
    const repository = await this.#api.request<{ mainbranch?: { name: string } | null }>(
      "GET",
      this.#api.repository(repo),
    );
    const branch = repository.mainbranch?.name;
    if (!branch) throw new Error(`${repo.path} has no branch yet`);
    return branch;
  }

  async findChangeRequest(repo: RepoRef, head: string): Promise<ChangeRequest | undefined> {
    const query = new URLSearchParams({
      state: "OPEN",
      q: `source.branch.name = ${JSON.stringify(head)}`,
    });
    const requests = await this.#api.list<PullRequestJson>(
      `${this.#api.repository(repo)}/pullrequests?${query}`,
    );
    const own = requests.find(
      (request) => request.source.branch.name === head && !this.#fromFork(request),
    );
    return own === undefined ? undefined : this.#changeRequest(repo, own);
  }

  async openChangeRequest(repo: RepoRef, input: ChangeRequestInput): Promise<ChangeRequest> {
    const request = await this.#api.request<PullRequestJson>(
      "POST",
      `${this.#api.repository(repo)}/pullrequests`,
      {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.head } },
        destination: { branch: { name: input.base } },
        close_source_branch: false,
        ...(input.draft ? { draft: true } : {}),
      },
    );
    return this.#changeRequest(repo, request);
  }

  async listChangeRequests(repo: RepoRef): Promise<ChangeRequest[]> {
    const requests = await this.#api.list<PullRequestJson>(
      `${this.#api.repository(repo)}/pullrequests?state=OPEN`,
    );
    return Promise.all(requests.map((request) => this.#changeRequest(repo, request)));
  }

  /** Build statuses of Pipelines and other services, one per key. */
  async checks(repo: RepoRef, sha: string): Promise<CheckResults> {
    if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
    const statuses = await this.#api.list<{
      key: string;
      name?: string;
      state: "INPROGRESS" | "SUCCESSFUL" | "FAILED" | "STOPPED";
      url?: string;
      description?: string;
    }>(`${this.#api.repository(repo)}/commit/${sha}/statuses`);
    const failures = statuses
      .filter(({ state }) => state === "FAILED" || state === "STOPPED")
      .map(({ key, name: label, url, description }) => ({
        name: label || key,
        ...(url ? { url } : {}),
        ...(description ? { summary: description } : {}),
      }));
    if (statuses.length === 0) return { state: "none", failures };
    if (statuses.some(({ state }) => state === "INPROGRESS")) return { state: "pending", failures };
    return { state: failures.length > 0 ? "failed" : "passed", failures };
  }

  async reportCheck(repo: RepoRef, sha: string, check: CheckReport): Promise<void> {
    if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
    await this.#api.request("POST", `${this.#api.repository(repo)}/commit/${sha}/statuses/build`, {
      key: checkKey(check.name),
      name: check.name,
      state: REPORT_STATES[check.state],
      description: check.description.slice(0, MAX_DESCRIPTION),
      // Bitbucket needs an address: without one, the commit's own.
      url: check.url ?? `https://${BITBUCKET_HOST}/${repo.path}/commits/${sha}`,
    });
  }

  async getChangeRequest(repo: RepoRef, id: string): Promise<ChangeRequest> {
    return this.#changeRequest(repo, await this.#pullRequest(repo, id));
  }

  async updateChangeRequest(
    repo: RepoRef,
    id: string,
    update: { title?: string; body?: string },
  ): Promise<ChangeRequest> {
    const before = await this.#pullRequest(repo, id);
    const request = await this.#api.request<PullRequestJson>(
      "PUT",
      `${this.#api.repository(repo)}/pullrequests/${before.id}`,
      {
        title: update.title ?? before.title,
        ...(update.body === undefined ? {} : { description: update.body }),
      },
    );
    return this.#changeRequest(repo, request);
  }

  /** Merges as `method` says, if the repository's merge checks let it. */
  async mergeChangeRequest(
    repo: RepoRef,
    id: string,
    { sha, method }: MergeInput,
  ): Promise<MergeOutcome> {
    const request = await this.#pullRequest(repo, id);
    const head = await this.#headSha(repo, request);
    if (head !== sha) {
      return { merged: false, reason: "the pull request has new commits", retry: false };
    }
    // Merged in the background after an earlier try.
    if (request.state === "MERGED") return { merged: true };
    if (request.state !== "OPEN") {
      return {
        merged: false,
        reason: `the pull request is ${request.state.toLowerCase()}`,
        retry: false,
      };
    }
    try {
      const { status } = await this.#api.send(
        "POST",
        `${this.#api.repository(repo)}/pullrequests/${request.id}/merge`,
        { merge_strategy: STRATEGIES[method], close_source_branch: false },
      );
      // 202: Bitbucket merges in the background; the next try finds it merged.
      return status === 202
        ? { merged: false, reason: "Bitbucket is still merging", retry: true }
        : { merged: true };
    } catch (error) {
      if (!(error instanceof BitbucketError) || ![400, 401, 403, 409, 555].includes(error.status)) {
        throw error;
      }
      return { merged: false, reason: `Bitbucket says: ${error.detail}`, retry: false };
    }
  }

  /**
   * Bitbucket has no reviews like GitHub's, so they are made from the
   * participants' approvals and requested changes, and from every comment as
   * a review that only comments. Each is on the commit the pull request had
   * when it was made, as its activity tells.
   */
  async listReviews(repo: RepoRef, id: string): Promise<Review[]> {
    const request = await this.#pullRequest(repo, id);
    const path = `${this.#api.repository(repo)}/pullrequests/${request.id}`;
    const [comments, activity, me] = await Promise.all([
      this.#api.list<CommentJson>(`${path}/comments`),
      this.#api.list<{ update?: { date: string; source?: { commit?: { hash?: string } } } }>(
        `${path}/activity`,
      ),
      this.#whoAmI(),
    ]);
    const pushes = (
      await Promise.all(
        activity.flatMap(({ update }) => {
          const hash = update?.source?.commit?.hash;
          return update && hash && SHORT_SHA.test(hash)
            ? [this.#fullSha(repo, hash).then((sha) => ({ sha, at: Date.parse(update.date) }))]
            : [];
        }),
      )
    ).sort((a, b) => a.at - b.at);
    const commitAt = (time: number) => pushes.filter(({ at }) => at <= time).at(-1)?.sha ?? "";

    const reviews: Omit<Review, "canWrite">[] = [];
    const ids = new Map<string, string>();
    for (const participant of request.participants ?? []) {
      const verdict: ReviewVerdict | undefined =
        participant.state === "changes_requested"
          ? "changes_requested"
          : participant.approved || participant.state === "approved"
            ? "approved"
            : undefined;
      if (verdict === undefined || !participant.participated_on) continue;
      const author = name(participant.user);
      if (participant.user.account_id) ids.set(author, participant.user.account_id);
      const at = Date.parse(participant.participated_on);
      reviews.push({
        id: `${verdict}-${participant.user.account_id ?? author}`,
        author,
        verdict,
        body: "",
        commitSha: commitAt(at),
        submittedAt: new Date(at),
        comments: [],
      });
    }
    for (const comment of comments) {
      if (comment.deleted || (me !== undefined && comment.user.account_id === me)) continue;
      const author = name(comment.user);
      if (comment.user.account_id) ids.set(author, comment.user.account_id);
      const at = Date.parse(comment.created_on);
      const inline = comment.inline;
      const line = inline?.to ?? inline?.from ?? undefined;
      const url = comment.links?.html?.href;
      reviews.push({
        id: String(comment.id),
        author,
        verdict: "commented",
        body: inline ? "" : comment.content.raw,
        commitSha: commitAt(at),
        submittedAt: new Date(at),
        comments: inline
          ? [
              {
                author,
                body: comment.content.raw,
                path: inline.path,
                ...(line ? { line } : {}),
                ...(url ? { url } : {}),
              },
            ]
          : [],
      });
    }
    const writers = new Set<string>();
    for (const [author, account] of ids) {
      if (await this.#mayWrite(repo, account)) writers.add(author);
    }
    return reviews
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())
      .map((review) => ({ ...review, canWrite: writers.has(review.author) }));
  }

  /** Runs a custom pipeline (`pipelines.custom.<workflow>`) at a branch, with variables. */
  async startPipeline(repo: RepoRef, input: PipelineInput): Promise<PipelineRun> {
    const workflow = input.workflow ?? "";
    if (!CUSTOM.test(workflow)) {
      throw new Error(
        `not a custom pipeline of bitbucket-pipelines.yml: ${JSON.stringify(workflow)}`,
      );
    }
    const variables = Object.entries(input.inputs).map(([key, value]) => {
      if (!VARIABLE.test(key)) throw new Error(`not a Bitbucket variable name: ${key}`);
      return { key, value };
    });
    const started = await this.#api.request<PipelineJson>(
      "POST",
      `${this.#api.repository(repo)}/pipelines/`,
      {
        target: {
          type: "pipeline_ref_target",
          ref_type: "branch",
          ref_name: input.ref,
          selector: { type: "custom", pattern: workflow },
        },
        variables,
      },
    );
    return this.#pipelineRun(repo, started);
  }

  async pipeline(repo: RepoRef, id: string): Promise<PipelineRun> {
    if (!/^\{[0-9a-f-]{36}\}$/i.test(id)) throw new Error(`not a pipeline: ${id}`);
    const path = `${this.#api.repository(repo)}/pipelines/${encodeURIComponent(id)}`;
    return this.#pipelineRun(repo, await this.#api.request<PipelineJson>("GET", path));
  }

  #pipelineRun(repo: RepoRef, pipeline: PipelineJson): PipelineRun {
    const { name, result } = pipeline.state;
    return {
      id: pipeline.uuid,
      url: `https://${BITBUCKET_HOST}/${repo.path}/pipelines/results/${pipeline.build_number}`,
      state:
        name === "COMPLETED"
          ? result?.name === "SUCCESSFUL"
            ? "succeeded"
            : result?.name === "STOPPED"
              ? "cancelled"
              : "failed"
          : name === "IN_PROGRESS"
            ? "running"
            : "queued",
    };
  }

  async comment(repo: RepoRef, id: string, body: string): Promise<void> {
    await this.#api.request(
      "POST",
      `${this.#api.repository(repo)}/pullrequests/${this.#id(id)}/comments`,
      { content: { raw: body } },
    );
  }

  /**
   * Whether the account may write, as the repository's own permissions for it
   * say. Bitbucket tells this only to a token with admin rights; without, no
   * one counts, and only the approvers a gate names decide.
   */
  async #mayWrite(repo: RepoRef, account: string): Promise<boolean> {
    try {
      const { permission } = await this.#api.request<{ permission?: string }>(
        "GET",
        `${this.#api.repository(repo)}/permissions-config/users/${encodeURIComponent(account)}`,
      );
      return permission === "write" || permission === "admin";
    } catch (error) {
      if (error instanceof BitbucketError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  #whoAmI(): Promise<string | undefined> {
    this.#me ??= this.#api
      .request<UserJson>("GET", "/user")
      .then((user) => user.account_id)
      .catch(() => {
        this.#me = undefined;
        return undefined;
      });
    return this.#me;
  }

  #fullSha(repo: RepoRef, hash: string): Promise<string> {
    if (SHA.test(hash)) return Promise.resolve(hash);
    const key = `${repo.path}\n${hash}`;
    let full = this.#commits.get(key);
    if (full === undefined) {
      full = this.#api
        .request<{ hash: string }>("GET", `${this.#api.repository(repo)}/commit/${hash}`)
        .then(({ hash: long }) => {
          if (!SHA.test(long) || !long.startsWith(hash)) throw new Error(`not the commit ${hash}`);
          return long;
        });
      full.catch(() => this.#commits.delete(key));
      this.#commits.set(key, full);
      if (this.#commits.size > 10_000) {
        const oldest = this.#commits.keys().next().value;
        if (oldest !== undefined) this.#commits.delete(oldest);
      }
    }
    return full;
  }

  #headSha(repo: RepoRef, request: PullRequestJson): Promise<string> {
    const hash = request.source.commit?.hash;
    if (!hash || !SHORT_SHA.test(hash)) throw new Error(`pull request ${request.id} has no commit`);
    return this.#fullSha(repo, hash);
  }

  #pullRequest(repo: RepoRef, id: string): Promise<PullRequestJson> {
    return this.#api.request<PullRequestJson>(
      "GET",
      `${this.#api.repository(repo)}/pullrequests/${this.#id(id)}`,
    );
  }

  #id(id: string): number {
    const number = Number(id);
    if (!/^[1-9]\d{0,9}$/.test(id) || !Number.isSafeInteger(number)) {
      throw new Error(`not a pull request: ${id}`);
    }
    return number;
  }

  #fromFork(request: PullRequestJson): boolean {
    const from = request.source.repository?.full_name;
    const to = request.destination.repository?.full_name;
    return from !== undefined && to !== undefined && from !== to;
  }

  async #changeRequest(repo: RepoRef, request: PullRequestJson): Promise<ChangeRequest> {
    return {
      id: String(request.id),
      number: request.id,
      url: request.links.html.href,
      state: request.state === "MERGED" ? "merged" : request.state === "OPEN" ? "open" : "closed",
      title: request.title,
      head: request.source.branch.name,
      base: request.destination.branch.name,
      headSha: await this.#headSha(repo, request),
      author: name(request.author),
      fromFork: this.#fromFork(request),
    };
  }
}
