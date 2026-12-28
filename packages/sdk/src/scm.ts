/**
 * Source code hosting: GitHub, GitLab, Gitea/Forgejo, Bitbucket, ...
 *
 * The contract is host-agnostic. A pull request (GitHub) or merge request
 * (GitLab) is a "change request". An ScmHost runs in the control plane only;
 * its credentials never enter a run sandbox.
 */
import type { Secret } from "./secret.js";

/**
 * A repository on a host. `path` is everything after the host, without `.git`:
 * `acme/shop` on GitHub, `acme/team/sub/shop` on GitLab with subgroups.
 */
export interface RepoRef {
  host: string;
  path: string;
}

/**
 * How the control plane talks git to a repository: an HTTPS URL and
 * short-lived headers (for example `Authorization`) to send with every request.
 * Fetch again after `expiresAt`.
 */
export interface GitRemote {
  url: string;
  headers: Record<string, Secret>;
  expiresAt?: Date;
}

export const CHANGE_REQUEST_STATES = ["open", "merged", "closed"] as const;
export type ChangeRequestState = (typeof CHANGE_REQUEST_STATES)[number];

export interface ChangeRequest {
  /** Host-specific identifier, opaque to nightmill. */
  id: string;
  /** The number humans see, such as `#42` or `!42`. */
  number: number;
  url: string;
  state: ChangeRequestState;
  title: string;
  /** Source branch. */
  head: string;
  /** Target branch. */
  base: string;
  /** Commit the change request currently points to. */
  headSha: string;
  author: string;
  /** The source branch is in another repository: anyone may have made it. */
  fromFork: boolean;
}

/** A check nightmill did itself. A later report with the same name replaces the earlier one. */
export interface CheckReport {
  name: string;
  state: "pending" | "passed" | "failed";
  /** One short line. Everyone who can see the repository can read it. */
  description: string;
  url?: string;
}

/** What CI and other services say about a commit. */
export interface CheckResults {
  /** `none`: no checks. `pending`: some are not through yet. `failed`: all are, and one has failed. */
  state: "none" | "pending" | "passed" | "failed";
  failures: { name: string; url?: string; summary?: string }[];
}

export interface ChangeRequestInput {
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
}

/** `changes_requested` starts a rework round; `commented` alone does not. */
export const REVIEW_VERDICTS = ["approved", "changes_requested", "commented"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** A comment from a review; `path` and `line` are set when it refers to code. */
export interface ReviewComment {
  author: string;
  body: string;
  path?: string;
  line?: number;
  url?: string;
}

export interface Review {
  id: string;
  author: string;
  /** Whether the author may write to the repository. On a public one, anyone can review. */
  canWrite: boolean;
  verdict: ReviewVerdict;
  /** The review's summary text; may be empty. */
  body: string;
  /** Commit the review was made on. */
  commitSha: string;
  submittedAt: Date;
  comments: ReviewComment[];
}

export interface MergeInput {
  /** Merge only if the change request still points to this commit. */
  sha: string;
  method: "merge" | "squash" | "rebase";
}

export type MergeOutcome =
  | { merged: true }
  /** `retry`: the reason may go away by itself, such as a check that has not reported yet. */
  | { merged: false; reason: string; retry: boolean };

export interface ScmHost {
  /** Short-lived git access for the control plane. */
  remote(repo: RepoRef): Promise<GitRemote>;
  defaultBranch(repo: RepoRef): Promise<string>;
  /** The open change request from `head`, if any. */
  findChangeRequest(repo: RepoRef, head: string): Promise<ChangeRequest | undefined>;
  openChangeRequest(repo: RepoRef, input: ChangeRequestInput): Promise<ChangeRequest>;
  /** All that are open. */
  listChangeRequests(repo: RepoRef): Promise<ChangeRequest[]>;
  /** The results for a commit. May need more rights than the rest. */
  checks(repo: RepoRef, sha: string): Promise<CheckResults>;
  /** Shows the state of a check at a commit. May need more rights than the rest. */
  reportCheck(repo: RepoRef, sha: string, check: CheckReport): Promise<void>;
  getChangeRequest(repo: RepoRef, id: string): Promise<ChangeRequest>;
  updateChangeRequest(
    repo: RepoRef,
    id: string,
    update: { title?: string; body?: string },
  ): Promise<ChangeRequest>;
  /** Merges, as far as the rules of the repository allow it. Never overrides them. */
  mergeChangeRequest(repo: RepoRef, id: string, input: MergeInput): Promise<MergeOutcome>;
  /** Submitted reviews, oldest first. */
  listReviews(repo: RepoRef, id: string): Promise<Review[]>;
  comment(repo: RepoRef, id: string, body: string): Promise<void>;
  /** The repositories nightmill may work on here, for choosing one; if the host can tell. */
  listRepositories?(): Promise<RepositoryListing[]>;
  /**
   * Reads a webhook delivery, after checking that the host sent it: so
   * nightmill looks at once at what changed, instead of at its next round.
   * Throws a {@link WebhookRefused} if the delivery is not the host's.
   */
  readWebhook?(delivery: WebhookDelivery): Promise<WebhookEvent>;
  /**
   * Starts a pipeline of the repository's own CI/CD, such as a GitHub Actions
   * workflow, a GitLab pipeline or a Bitbucket custom pipeline, for a
   * deployment or a release. The credentials it deploys with stay in the CI.
   * Hosts without pipelines leave it out.
   */
  startPipeline?(repo: RepoRef, input: PipelineInput): Promise<PipelineRun>;
  /** How a pipeline that {@link startPipeline} started is going. */
  pipeline?(repo: RepoRef, id: string): Promise<PipelineRun>;
}

export interface PipelineInput {
  /**
   * Which pipeline: on GitHub the workflow's file name, such as `deploy.yml`;
   * on Bitbucket a custom pipeline's name; on GitLab none, since a ref has one
   * pipeline (its variables then tell the jobs what to do).
   */
  workflow?: string;
  /** The branch or tag it runs at. */
  ref: string;
  /** Inputs (GitHub) or variables (GitLab, Bitbucket). */
  inputs: Record<string, string>;
}

export interface PipelineRun {
  /** The host's id, to ask about it later. */
  id: string;
  /** Its page on the host. */
  url: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
}

export interface WebhookDelivery {
  /** Lower case. */
  headers: Record<string, string>;
  /** As it came: signatures are over these bytes. */
  body: Buffer;
}

export interface WebhookEvent {
  /** The repositories it concerns; none for one about the host itself, such as a ping. */
  repos: RepoRef[];
}

/** A delivery that is not the host's, such as one with a wrong signature. */
export class WebhookRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookRefused";
  }
}

export interface RepositoryListing {
  /** Such as `acme/shop`. */
  path: string;
  private: boolean;
  defaultBranch: string;
}
