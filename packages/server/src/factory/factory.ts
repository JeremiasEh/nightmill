import path from "node:path/posix";
import {
  type AgentStage,
  assessName,
  assessRisk,
  BUILTIN_CHECKS,
  BUILTIN_STAGES,
  type BuiltinCheck,
  builtinCheckOf,
  type Cause,
  type ChangedFile,
  type ChangeSize,
  type CheckStage,
  type CommandStage,
  conflictTag,
  deliveredPaths,
  deployName,
  type ExternalStage,
  earlier as earlierStages,
  type FactoryConfig,
  type Feedback,
  flowOf,
  gatePrincipals,
  isAssessName,
  isDelivered,
  isProtected,
  isProviderFailure,
  isReviewName,
  MAX_PATHS,
  modelWithin,
  nextModel,
  type PipelineStep,
  type PublishedChange,
  type Question,
  type RelatedChange,
  type Replay,
  type ReviewStage,
  RISK_LEVELS,
  type Risk,
  type RuleBreach,
  type RunRef,
  rateRisk,
  relatedBaseTag,
  relatedConflictTag,
  relatedPath,
  relatedTag,
  reviewName,
  riskRules,
  type Stage,
  type StageLimits,
  type TicketEvent,
  type TicketState,
  ticketPipeline,
  withProviderHint,
} from "@nightmill/core";
import type { RunInput } from "@nightmill/db";
import type { GitMirror } from "@nightmill/git";
import type { Secret } from "@nightmill/sdk";
import {
  type AgentEvent,
  type AgentInvocation,
  type AgentRuntime,
  type CheckEvent,
  type CheckReport,
  checkInvocation,
  type Finding,
  type ImageBuilder,
  type Isolation,
  isRateLimited,
  type Logger,
  type ModelUsage,
  mcpEndpoint,
  modelEndpoint,
  parseCheckLine,
  type RegistryLogin,
  type RepoRef,
  type RunHandle,
  type RunLimits,
  type Runner,
  type RunnerEvent,
  RunRejectedError,
  type RunSpec,
  registryEndpoint,
} from "@nightmill/sdk";
import { imageRegistry, type SealedSecret } from "@nightmill/sdk/sealed";
import type { Pool } from "pg";
import { audit, NIGHTMILL } from "../api/audit.js";
import { isModelFile } from "../architecture/model.js";
import { architectureDelta, type ModelElsewhere } from "../architecture/read.js";
import type { CommandContext, CommandHandlers } from "../engine/engine.js";
import { readLessons } from "../engine/lessons.js";
import type { Actor, TicketStore } from "../engine/store.js";
import { SPAN_KIND, type Tracer } from "../telemetry.js";
import {
  type AgentVerdict,
  DEFAULT_REVIEW_PROMPT,
  DEFAULT_VERIFY_PROMPT,
  parseVerdict,
  reviewComment,
  reviewPrompt,
} from "./agent-review.js";
import { ApprovalError, jiraApproval, type Opened, serviceNowApproval } from "./approvals.js";
import { assessPrompt, DEFAULT_ASSESS_PROMPT, parseRating } from "./assessment.js";
import {
  hasAutonomy,
  readState as readAutonomyState,
  readRecord,
  tighten as tightenAutonomy,
  tightenReason,
} from "./autonomy.js";
import {
  budgetStatus,
  budgetUsedUp,
  periodStart,
  type SharedBudget,
  sharedBudgetUsedUp,
  spentBy,
} from "./budget.js";
import { checkComment, checkVerdict, findingCounts, MAX_FINDINGS } from "./checks.js";
import { costSinceAPerson, ticketLimitReason, unusualDay, unusualTickets } from "./costs.js";
import { acceptanceCriteria, criteriaNote } from "./criteria.js";
import { composePrompt, evalReport, readEvals } from "./evals.js";
import {
  type EvidenceSigner,
  evidenceComment,
  type Policy,
  policyOf,
  readEvidence,
} from "./evidence.js";
import {
  answerFeedback,
  type ExternalAnswer,
  ExternalAnswer as ExternalAnswerSchema,
  type ExternalRequest,
  externallySigned,
  sendExternal,
} from "./external.js";
import { scanReverts } from "./failures.js";
import { FOLLOW_UPS_NOTE, type FollowUpProposal, parseFollowUps } from "./follow-ups.js";
import { LEARN_PROMPT, learningNotes } from "./learning.js";
import { FactoryMarks } from "./marks.js";
import { type MergeResult, mergeApproved, type RelatedTarget } from "./merging.js";
import { type Notifier, type Waiting, waitingOf } from "./notify.js";
import { HostPauses } from "./pauses.js";
import { costOf, type Prices } from "./prices.js";
import type { Project, Projects } from "./projects.js";
import { parseQuestions, QUESTIONS_NOTE, questionsMarkdown } from "./questions.js";
import { Recordings } from "./recordings.js";
import {
  builtinPrompt,
  repoPath,
  resolveApprovers,
  resolveHosts,
  resolvePrinciples,
} from "./resolve.js";
import {
  checksFeedback,
  commentCommands,
  decideFromReviews,
  type ReviewDecision,
} from "./reviews.js";
import { riskNote } from "./risk.js";
import type { RunLogs } from "./run-logs.js";
import { type Stop, type Stops, stopReason } from "./stops.js";
import { TaskWatcher } from "./tasks.js";

/** Where run bundles go: the directory the runner reads them from. */
export interface InputBundles {
  writeInput(runId: string, bundle: Buffer): Promise<string>;
  writeContext(runId: string, archive: Buffer): Promise<string>;
  read(location: string): Promise<Buffer>;
  remove?(runId: string): Promise<void>;
}

export interface FactoryOptions {
  pool: Pool;
  /** Milliseconds between two looks at a pipeline of the CI. Default: 15 seconds. */
  pipelinePollMs?: number;
  projects: Projects;
  /** `attach` (as `RemoteRunner` has it) lets a restarted control plane follow a run that kept going. */
  runner: Runner & Partial<ImageBuilder> & { attach?(runId: string): Promise<RunHandle> };
  bundles: InputBundles;
  mirror: GitMirror;
  logs: RunLogs;
  logger: Logger;
  run: { isolation: Isolation; limits: RunLimits };
  /**
   * Logins to private image registries, by registry, sealed for the runner:
   * a run or build gets the one of its image's registry.
   */
  registryLogins?: Record<string, { username: string; password: SealedSecret }>;
  /** Branches nightmill works on: `<prefix><ticket id>`. Default `nightmill/`. */
  branchPrefix?: string;
  /** What models cost; for runs whose agent did not get to say it. */
  prices?: Prices;
  /** Where people open the web interface; checks link to it. */
  publicUrl?: string;
  /** Emergency stops: none without. */
  stops?: Stops;
  /** Tells chats and webhooks when a ticket waits for a person. */
  notifier?: Notifier;
  /** Tells the people themselves, on their phones and browsers. */
  push?: { waiting(waiting: Waiting): Promise<void> };
  /** Signs evidence packages, which then name this version of nightmill. */
  evidence?: { signer?: EvidenceSigner; version: string };
  /** Sends a span for each finished run, if traces are sent anywhere. */
  tracer?: Tracer | undefined;
  /** What test suites recorded; by default in the git copies, for 7 days after the ticket. */
  recordings?: Recordings;
  /** The images of nightmill's checks, as the deployment built or fetched them. */
  checkImages?: Partial<Record<BuiltinCheck, string>>;
  /** The secret an `external` stage signs with: `stages_<name>`, by `<name>`. */
  stageSecret?: (name: string) => Promise<Secret>;
  /** For `external` stages' requests; `fetch` by default. */
  fetch?: typeof fetch;
}

/** What an `external` stage's run keeps: whom it asked, until when, and what it opened there. */
interface ExternalState {
  system: string;
  host: string;
  sentAt: string;
  answerBy: string;
  /** The pipeline, issue or change request it looks at. */
  ref?: string;
  url?: string;
  label?: string;
  lookedAt?: string;
}

/** What a run is of: an agent's work, a command, a check, or a call to another system. */
type RunStage = AgentStage | CommandStage | CheckStage | ExternalStage;

const WORKSPACE = "/workspace";
/** The home of a check's run, as the runner gives it by default; its task goes there. */
const CHECK_HOME = "/home/nightmill";
/** Time limit of a sandbox image's build. */
const BUILD_TIMEOUT_SECONDS = 1800;
/** How much of a failed build's output goes into the ticket's history; the run's log has all. */
const BUILD_ERROR_LINES = 5;
/** The same for a command that failed. */
const COMMAND_ERROR_LINES = 20;
const MAX_ERROR_LINE = 500;
/** While webhooks arrive, a project is looked at in full this often all the same. */
const HOOKED_POLL_MS = 10 * 60 * 1000;
const hookedKey = (project: Project) => `hooked:${project.scmName ?? "scm"}`;
/** Whose limits each part of a look counts against. */
const scmHost = (project: Project) => `scm:${project.scmName ?? "scm"}`;
const trackerOf = (project: Project) => project.trackerHost ?? scmHost(project);
/** After a host said nightmill asks too often: a project looked at no more often than this. */
const CAREFUL_LOOK_MS = 5 * 60_000;
/** How often each project's default branches are searched for reverts of merged changes. */
const REVERT_SCAN_MS = 15 * 60 * 1000;
/** How long errors are taken for passing ones when a change is to be merged. */
const GIVE_UP_MERGING_MS = 15 * 60_000;
const AGENT: Actor = { type: "agent" };

/** What a span of a finished run tells, as `update … returning` gives it. */
interface FinishedRun {
  id: string;
  ticketId: string;
  stage: string;
  attempt: number;
  status: string;
  model: string | null;
  inputTokens: string;
  outputTokens: string;
  costMicroUsd: string;
  error: string | null;
  startedAt: Date;
  finishedAt: Date;
  project: string | null;
  externalId: string | null;
}
const FINISHED_RUN = `id, ticket_id as "ticketId", stage, attempt, status, model,
  input_tokens as "inputTokens", output_tokens as "outputTokens", cost_microusd as "costMicroUsd",
  error, started_at as "startedAt", finished_at as "finishedAt",
  (select p.slug from tickets t join projects p on p.id = t.project_id where t.id = runs.ticket_id)
    as project,
  (select t.external_id from tickets t where t.id = runs.ticket_id) as "externalId"`;
const SYSTEM: Actor = { type: "system", id: "factory" };
/** Failed checks on its pull request, when they send the work back. */
const CHECKS: Actor = { type: "system", id: "checks" };

const DEFAULT_PROMPT = [
  "Implement the ticket above in this repository.",
  "Keep the change focused on the ticket, follow the conventions you find,",
  "and add or update tests where the repository has them.",
].join("\n");

/**
 * Where a run reads each private registry: `NIGHTMILL_REGISTRY_<NAME>`, such
 * as `NIGHTMILL_REGISTRY_NPM`, for `.npmrc`, `pip.conf` and the like.
 */
export function registryEnv(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.map((name) => [
      `NIGHTMILL_REGISTRY_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`,
      `${registryEndpoint(name)}/`,
    ]),
  );
}

/** Added to every task: its prompt is written once, and then runs unattended. */
const taskNote = (cause: Cause | null) =>
  "If there is nothing to do, change nothing and say so in your summary. Otherwise commit your " +
  `changes; they ${cause?.change === undefined ? "become a" : "are added to the"} pull request.`;

/** The instance's run limits, with a stage's own where they are stricter. */
export function stageLimits(instance: RunLimits, stage: StageLimits | undefined): RunLimits {
  const timeout = stage?.timeout;
  if (timeout === undefined) return instance;
  return { ...instance, timeoutSeconds: Math.min(instance.timeoutSeconds, timeout * 60) };
}

/** What publishing tells about a change: its risk and size, and for conditions its files and the ticket's labels. */
interface Rated {
  risk: Risk;
  size: ChangeSize;
  paths?: string[];
  manyPaths?: true;
  labels?: string[];
}

/** A ticket that a pull request can move on. */
interface Reviewable {
  ticketId: string;
  stage: string;
  task: string | null;
  replay: Replay | null;
  flow: string | null;
  phase: string;
  /** What its stage published last. */
  change: PublishedChange | null;
  /** What any of its stages published last: tests and verification publish nothing. */
  latest: PublishedChange | null;
  risk: Risk | null;
  /** In a deploy stage, the environment it waits at. */
  environment: string | null;
  /** The id of the pull request it was made for. */
  given: string | null;
  /** Since when it is in its phase. */
  since: Date;
}

interface TicketRow {
  externalId: string;
  title: string;
  url: string | null;
  /** The task that made the ticket; it is in no tracker then. */
  task: string | null;
  /** The event behind it, if there is one. */
  cause: Cause | null;
  /** Set if it repeats the run of another ticket. It publishes nothing. */
  replay: Replay | null;
  /** The tracker's; some make the risk higher. */
  labels: string[];
  /** How often its pull requests were merged: after a merge, stages work on a follow-up. */
  merges: number;
  /** The flow the project's rules gave it; null for the default. */
  flow: string | null;
}

interface RunRow {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  baseCommit: string | null;
  resultCommit: string | null;
  error: string | null;
}

/** Turns a ticket id into a branch name segment. */
export function branchSegment(externalId: string): string {
  const slug = externalId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/\.{2,}/g, ".")
    .slice(0, 60);
  if (slug === "") throw new Error(`cannot make a branch name from ticket ${externalId}`);
  return slug.endsWith(".lock") ? `${slug}-` : slug;
}

/** Tells the agent which paths it must leave alone, if the project protects any. */
function protectedNote(patterns: readonly string[] | undefined): string {
  if (patterns === undefined || patterns.length === 0) return "";
  return [
    "## Protected paths",
    "",
    "Do not change, add, move or delete anything at these paths: a run that does is refused. If one of them seems wrong, say so in your summary instead.",
    "",
    ...patterns.map((pattern) => `- \`${pattern}\``),
  ].join("\n");
}

/** The tracker as people name it, for what the web interface shows. */
function trackerTitle(plugin: string): string {
  return (
    {
      git: "Ticket files",
      github: "GitHub issues",
      gitlab: "GitLab issues",
      jira: "Jira",
      linear: "Linear",
    }[plugin] ?? plugin
  );
}

/**
 * What went wrong, as people read it. A request that never got an answer
 * says why, such as `fetch failed: getaddrinfo ENOTFOUND jira.example.com`,
 * not only that it failed.
 */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error && cause.message !== "" && !error.message.includes(cause.message)) {
    return `${error.message}: ${cause.message}`;
  }
  return error.message;
}

function describeEnd(end: { reason: string; exitCode?: number; message?: string }): string {
  const detail = end.reason === "exited" ? `exit code ${end.exitCode}` : end.reason;
  return `${detail}${end.message ? ` (${end.message})` : ""}`;
}

/**
 * Carries out the orchestrator's commands with the real parts: the git
 * mirror and the runner for runs, the SCM host for change requests, the
 * tracker for progress. Each step can be repeated after a crash: what is
 * done already is recognized and not done twice.
 */
/** One of a project's other repositories, as a run gets it. */
interface RelatedRepo {
  name: string;
  repo: RepoRef;
  tag: string;
  sha: string;
  write?: true;
  base?: string;
}

export class Factory {
  readonly #options: FactoryOptions;
  readonly #prefix: string;
  readonly #pipelinePoll: number;
  readonly #watcher: TaskWatcher;
  /**
   * When a genuine webhook last came from each host, each project was last
   * looked at in full and searched for reverts: on any server.
   */
  readonly #marks: FactoryMarks;
  /** Hosts that asked nightmill to wait. */
  readonly #pauses: HostPauses;

  constructor(options: FactoryOptions) {
    this.#options = options;
    this.#watcher = new TaskWatcher(options);
    this.#marks = new FactoryMarks(options.pool);
    this.#pauses = new HostPauses(options.pool);
    this.#prefix = options.branchPrefix ?? "nightmill/";
    this.#pipelinePoll = options.pipelinePollMs ?? 15_000;
    this.recordings =
      options.recordings ??
      new Recordings({
        pool: options.pool,
        mirror: options.mirror,
        repoOf: async (projectId) => (await options.projects.get(projectId)).repo,
        logger: options.logger,
        keepDays: 7,
      });
  }

  /** What test suites recorded. */
  readonly recordings: Recordings;

  readonly handlers: CommandHandlers = {
    "start-run": (command, context) => this.#startRun(command, context),
    "cancel-run": (command, context) => this.#cancelRun(command, context),
    publish: (command, context) => this.#publish(command, context),
    notify: async (command, context) => {
      const { notifier, publicUrl } = this.#options;
      if (notifier === undefined) return;
      const [ticket, project] = await Promise.all([
        this.#ticket(context.ticketId),
        this.#options.projects.get(context.projectId),
      ]);
      // A repeated run of the stage does not tell anyone again.
      if (ticket.replay !== null) return;
      await notifier.sendStage(command.to, {
        project: project.slug,
        ticket: {
          id: context.ticketId,
          externalId: ticket.externalId,
          title: ticket.title,
          url: ticket.url,
        },
        stage: command.stage,
        message: command.message ?? null,
        link: publicUrl ? new URL(`/tickets/${context.ticketId}`, publicUrl).href : null,
      });
    },
    report: async (command, context) => {
      const [ticket, project] = await Promise.all([
        this.#ticket(context.ticketId),
        this.#options.projects.get(context.projectId),
      ]);
      if (command.status === "done" || command.status === "cancelled") {
        await this.recordings.ticketOver(context.ticketId);
      }
      if (command.status === "waiting" && ticket.replay === null) {
        await this.#notify(project, ticket, context);
      }
      if (ticket.task !== null || ticket.replay !== null) return;
      const { publicUrl } = this.#options;
      await project.tracker.reportProgress(ticket.externalId, {
        status: command.status,
        ...(command.stage === undefined ? {} : { stage: command.stage }),
        ...(publicUrl && { link: new URL(`/tickets/${context.ticketId}`, publicUrl).href }),
      });
      if (command.status === "done" && project.config.evidence?.comment) {
        await this.#postEvidence(project, context);
      }
    },
  };

  async #ticket(ticketId: string): Promise<TicketRow> {
    const { rows } = await this.#options.pool.query<TicketRow>(
      `select external_id as "externalId", title, external_url as url, task, cause, replay, labels,
         flow,
         (select count(*)::int from ticket_events e
          where e.ticket_id = tickets.id and e.type = 'change.merged'
            and not e.payload ? 'ignored') as merges
       from tickets where id = $1`,
      [ticketId],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`unknown ticket ${ticketId}`);
    return row;
  }

  #branch(ticket: TicketRow): string {
    if (ticket.cause?.change !== undefined) return ticket.cause.change.branch;
    return this.#ownBranch(ticket);
  }

  #ownBranch(ticket: TicketRow): string {
    // Apart from the tracker's tickets, which may have the same id.
    const directory = ticket.replay ? "replays/" : ticket.task === null ? "" : "tasks/";
    // After a merge, what it changes goes into a follow-up pull request of its own.
    const followUp =
      ticket.merges === 0 ? "" : ticket.merges === 1 ? "-follow-up" : `-follow-up-${ticket.merges}`;
    return `${this.#prefix}${directory}${branchSegment(ticket.externalId)}${followUp}`;
  }

  /**
   * Whether the pull request the ticket works on now is the last it merges:
   * only that one closes the tracker's issue, which later stages still read.
   */
  #mergesLast(project: Project, ticket: TicketRow): boolean {
    const config = this.#pipeline(project, ticket);
    const { stages } = flowOf(config);
    const merges = config.stages.filter(
      (stage) => stage.kind === "merge" && stages.includes(stage.name),
    ).length;
    return ticket.merges + 1 >= merges;
  }

  #pipeline(project: Project, ticket: TicketRow): FactoryConfig {
    return ticketPipeline(project.config, ticket);
  }

  /** The stages of the ticket's flow before `name`, in their order. */
  #earlier(project: Project, ticket: TicketRow, name: string): Stage[] {
    const config = this.#pipeline(project, ticket);
    return earlierStages(flowOf(config), name).flatMap((before) => {
      const found = config.stages.find((candidate) => candidate.name === before);
      return found === undefined ? [] : [found];
    });
  }

  #stage(project: Project, ticket: TicketRow, name: string): RunStage {
    const { stages } = this.#pipeline(project, ticket);
    const stage = stages.find((candidate) => candidate.name === name);
    if (stage === undefined) {
      const reviewed = this.#reviewedStage(project, ticket, name);
      if (reviewed?.agentReview !== undefined) {
        // Runs like any agent, only its result is used differently.
        const { prompt: _, agentReview: __, delivers: ___, ...rest } = reviewed;
        // It looks at work of others, and has no use for tools that can change something.
        return { ...rest, ...reviewed.agentReview, mcp: [], name };
      }
      const assessed = this.#assessedStage(project, ticket, name);
      const assess = project.config.risk?.assess;
      if (assessed !== undefined && assess !== undefined) {
        const { prompt: _, agentReview: __, ...rest } = assessed;
        return { ...rest, ...assess, network: [], mcp: [], name };
      }
    }
    // Its suites run as one command, at the ticket's branch.
    if (stage?.kind === "tests" && stage.run !== undefined) {
      return {
        kind: "command",
        name,
        ...stage.run,
        atBranch: true,
        ...(stage.limits && { limits: stage.limits }),
      };
    }
    // So do an environment's deploy and check.
    for (const deploy of stages) {
      if (deploy.kind !== "deploy") continue;
      const environment = deploy.environments.find(
        (candidate) => deployName(deploy.name, candidate.name) === name,
      );
      if (environment?.pipeline !== undefined) {
        const { inputs } = environment.pipeline;
        const pipeline = {
          ...environment.pipeline,
          inputs: Object.fromEntries(
            Object.entries(inputs).map(([key, value]) => [
              key,
              value.replaceAll("<environment>", environment.name),
            ]),
          ),
        };
        return { kind: "command", name, command: "", network: [], pipeline };
      }
      if (environment?.run !== undefined) {
        return { kind: "command", name, ...environment.run, atBranch: true };
      }
    }
    if (
      stage?.kind !== "agent" &&
      stage?.kind !== "command" &&
      stage?.kind !== "check" &&
      stage?.kind !== "external"
    ) {
      throw new Error(`stage ${name} has nothing to run`);
    }
    return stage;
  }

  /**
   * The stage whose work a run looks at, if it is an agent review. For a
   * `review` stage, the agent stage before it that did the work, with the
   * review's own agent, model and instructions.
   */
  #reviewedStage(project: Project, ticket: TicketRow, name: string): AgentStage | undefined {
    const { stages } = this.#pipeline(project, ticket);
    const review = stages.find(
      (stage): stage is ReviewStage => stage.kind === "review" && reviewName(stage.name) === name,
    );
    if (review !== undefined) {
      const writer = this.#earlier(project, ticket, review.name).findLast(
        (stage): stage is AgentStage => stage.kind === "agent" && !stage.verifies,
      );
      if (writer === undefined) return undefined;
      const agentReview = {
        agent: review.agent ?? writer.agent,
        model: review.model ?? writer.model,
        ...(review.prompt !== undefined && { prompt: review.prompt }),
        network: review.network,
        rounds: review.rounds,
      };
      // Its runs have its own limits, not those of the stage it looks at.
      const { limits: _, ...rest } = writer;
      return { ...rest, agentReview, ...(review.limits && { limits: review.limits }) };
    }
    return stages.find(
      (stage): stage is AgentStage =>
        stage.kind === "agent" &&
        stage.agentReview !== undefined &&
        reviewName(stage.name) === name,
    );
  }

  /**
   * The stage whose work a run rates, if it is one that rates the risk. At a
   * `risk` stage, the agent stage before it that did the work: its agent rates.
   */
  #assessedStage(project: Project, ticket: TicketRow, name: string): AgentStage | undefined {
    if (project.config.risk?.assess === undefined) return undefined;
    const { stages } = this.#pipeline(project, ticket);
    const rater = stages.find((stage) => stage.kind === "risk" && assessName(stage.name) === name);
    if (rater !== undefined) {
      return this.#earlier(project, ticket, rater.name).findLast(
        (stage): stage is AgentStage => stage.kind === "agent" && !stage.verifies,
      );
    }
    return stages.find(
      (stage): stage is AgentStage => stage.kind === "agent" && assessName(stage.name) === name,
    );
  }

  /**
   * The model a stage's try goes on with when its last try failed because the
   * provider did: the next of the model's fallbacks the project may use.
   */
  async #failover(
    context: CommandContext,
    project: Project,
    stage: RunStage,
    attempt: number,
  ): Promise<{ model: string; from: string } | undefined> {
    if (stage.kind !== "agent" || attempt <= 1) return undefined;
    const { rows } = await this.#options.pool.query<{
      attempt: number;
      status: string;
      model: string | null;
      error: string | null;
      failoverFrom: string | null;
    }>(
      `select attempt, status, model, error, failover_from as "failoverFrom" from runs
       where ticket_id = $1 and stage = $2 and attempt in ($3, $3 - 1)`,
      [context.ticketId, stage.name, attempt],
    );
    // A run of this try that exists already, such as before a restart, keeps its model.
    const existing = rows.find((row) => row.attempt === attempt);
    if (existing !== undefined) {
      return existing.failoverFrom !== null && existing.model !== null
        ? { model: existing.model, from: existing.failoverFrom }
        : undefined;
    }
    const fallbacks = project.modelFallbacks?.[stage.model] ?? [];
    if (fallbacks.length === 0) return undefined;
    const last = rows.find((row) => row.attempt === attempt - 1);
    if (last?.status !== "failed" || !isProviderFailure(last.error ?? "")) return undefined;
    const failed = last.model ?? stage.model;
    const model = nextModel(stage.model, failed, fallbacks, (candidate) => {
      if (!modelWithin(candidate, project.modelLimits ?? [])) return false;
      try {
        project.agent(stage.agent, candidate);
        return true;
      } catch {
        return false;
      }
    });
    if (model === undefined) return undefined;
    context.logger.warn("the model's provider failed: the next try uses another model", {
      ticketId: context.ticketId,
      stage: stage.name,
      from: failed,
      to: model,
    });
    return { model, from: failed };
  }

  /** The run's row, created the first time. */
  async #runRow(
    context: CommandContext,
    stage: RunStage,
    attempt: number,
    /** How the project works as it starts, for the ticket's evidence. */
    policy: Policy,
    /** The model it replaces, whose provider failed the last try. */
    failoverFrom?: string,
  ): Promise<RunRow> {
    const by = stage.kind === "agent" ? stage : undefined;
    await this.#options.pool.query(
      `insert into runs (org_id, ticket_id, stage, attempt, agent_runtime, model, policy, failover_from)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (ticket_id, stage, attempt) do nothing`,
      [
        context.orgId,
        context.ticketId,
        stage.name,
        attempt,
        by?.agent ?? null,
        by?.model ?? null,
        policy,
        failoverFrom ?? null,
      ],
    );
    return this.#findRun(context.ticketId, { stage: stage.name, attempt }) as Promise<RunRow>;
  }

  async #findRun(ticketId: string, ref: RunRef): Promise<RunRow | undefined> {
    const { rows } = await this.#options.pool.query<RunRow>(
      `select id, status, base_commit as "baseCommit", result_commit as "resultCommit", error
       from runs where ticket_id = $1 and stage = $2 and attempt = $3`,
      [ticketId, ref.stage, ref.attempt],
    );
    return rows[0];
  }

  /**
   * Undefined if the ticket is no longer one in the tracker.
   * `main` is the default branch's commit: a run cannot change the instructions of the next one.
   */
  async #prompt(
    project: Project,
    ticket: TicketRow,
    ticketId: string,
    stage: AgentStage,
    main: string,
    /** The commit the run starts from: where earlier stages' documents are. */
    head: string,
  ): Promise<Omit<RunInput, "feedback"> | undefined> {
    const { replay } = ticket;
    if (replay !== null) {
      const { assignment, instructions, notes } = await this.#runInput(replay.run);
      return { assignment, instructions: replay.instructions ?? instructions, notes };
    }
    const task = project.config.tasks.find(({ name }) => name === ticket.task);
    // A verification's own prompt is what to check, given with the review's form.
    const instructions = stage.verifies
      ? ""
      : stage.prompt === undefined
        ? task?.learn
          ? LEARN_PROMPT
          : DEFAULT_PROMPT
        : (builtinPrompt(stage.prompt) ??
          (await this.#options.mirror.readFile(project.repo, main, repoPath(stage.prompt))));
    if (instructions === undefined) throw new Error(`the prompt ${stage.prompt} does not exist`);
    if (ticket.task !== null) {
      const lessons =
        task?.learn &&
        (await readLessons(this.#options.pool, {
          projectId: project.id,
          task: task.name,
          ticketId,
        }));
      return {
        assignment: `# Task \`${ticket.task}\``,
        instructions,
        notes: [
          ...(ticket.cause === null ? [] : [`## Why it starts now\n\n${ticket.cause.about}`]),
          ...(lessons ? [learningNotes(lessons, project.config.principles)] : []),
          taskNote(ticket.cause),
        ].join("\n\n"),
      };
    }
    const tracked = await project.tracker.getTicket(ticket.externalId);
    if (tracked === undefined) return undefined;
    const body = tracked.body.trim();
    return {
      assignment: [
        `# Ticket ${ticket.externalId}: ${tracked.title}`,
        body === "" ? "(The ticket has no description.)" : body,
        `## Your task: stage \`${stage.name}\``,
      ].join("\n\n"),
      instructions,
      notes: [
        this.#handOver(project, ticket, stage),
        await this.#criteria(project, ticket, stage, head, body),
        protectedNote(project.config.protected),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  /**
   * The acceptance criteria a run is told: those of the latest document an
   * earlier stage delivered that has some, or else the ticket's own.
   */
  async #criteria(
    project: Project,
    ticket: TicketRow,
    stage: AgentStage,
    head: string,
    body: string,
  ): Promise<string> {
    const segment = branchSegment(ticket.externalId);
    const preceding = this.#earlier(project, ticket, stage.name);
    let found: { criteria: string[]; from: string } | undefined;
    search: for (const before of [...preceding].reverse()) {
      for (const path of deliveredPaths(before, segment)) {
        const text = await this.#options.mirror.readFile(project.repo, head, path);
        const criteria = text === undefined ? [] : acceptanceCriteria(text);
        if (criteria.length > 0) {
          found = { criteria, from: `from \`${path}\`, written in stage \`${before.name}\`` };
          break search;
        }
      }
    }
    found ??= { criteria: acceptanceCriteria(body), from: "from the ticket" };
    // A verification also checks that the code has not left the architecture model behind.
    const drift =
      stage.verifies && !stage.uses ? await this.#driftCriterion(project, head) : undefined;
    if (drift !== undefined) {
      const from =
        found.criteria.length === 0
          ? "because the repository has an architecture model"
          : `${found.from}; the last because the repository has an architecture model`;
      return criteriaNote([...found.criteria, drift], from);
    }
    return found.criteria.length > 0 ? criteriaNote(found.criteria, found.from) : "";
  }

  /**
   * That code and architecture model agree, if the project has a model: in its
   * repository, or in one of its others, named `<name>:<folder>`.
   */
  async #driftCriterion(project: Project, head: string): Promise<string | undefined> {
    const { mirror } = this.#options;
    const files = (await mirror.files(project.repo, head)).filter(isModelFile);
    for (const { name, repo, scm } of project.related ?? []) {
      const theirs = await scm
        .defaultBranch(repo)
        .then((branch) => mirror.head(repo, branch))
        .catch(() => undefined);
      if (theirs === undefined) continue;
      const found = (await mirror.files(repo, theirs)).filter(isModelFile);
      files.push(...found.map((file) => `${name}:${file}`));
    }
    if (files.length === 0) return undefined;
    const folders = [
      ...new Set(
        files
          .map((file) => file.replace(/[^/:]*$/, "") || "./")
          .map((f) => (f.endsWith(":") ? `${f}./` : f)),
      ),
    ];
    const where = folders
      .slice(0, 3)
      .map((folder) => `\`${folder}\``)
      .join(", ");
    const agree = `The code and the LikeC4 architecture model in ${where} agree: what the code has, such as a service, a database or a call between them, is in the model, and the model shows nothing the code does not have`;
    const rules = project.config.architecture?.rules ?? [];
    if (rules.length === 0) return agree;
    const forbidden = rules.map(({ deny, because }) => `\`${deny}\` (${because})`).join("; ");
    return `${agree}. Neither the code nor the model has a relation these rules forbid, where \`*\` stands for one part of a name, \`**\` for any, \`kind:\` for a kind of element and \`#\` for a tag: ${forbidden}`;
  }

  /** What the stage is to deliver, and what earlier stages of the ticket delivered. */
  #handOver(project: Project, ticket: TicketRow, stage: AgentStage): string {
    const segment = branchSegment(ticket.externalId);
    const list = (paths: string[]) => paths.map((path) => `- \`${path}\``).join("\n");
    const earlier = this.#earlier(project, ticket, stage.name).flatMap((before) => {
      const paths = deliveredPaths(before, segment);
      return paths.length === 0 ? [] : [`From stage \`${before.name}\`:\n${list(paths)}`];
    });
    const own = deliveredPaths(stage, segment);
    return [
      ...(earlier.length === 0
        ? []
        : [
            [
              "## From earlier stages",
              "These documents were written in earlier stages of this ticket and approved at their gates. Read them before you start: they belong to your assignment. Where they and the ticket disagree, they are the newer word.",
              ...earlier,
            ].join("\n\n"),
          ]),
      ...(own.length === 0
        ? []
        : [
            [
              "## What you deliver",
              `This stage delivers documents, not code. Write your result into ${own.length === 1 ? "this file" : "these files"}; create ${own.length === 1 ? "it" : "them"}, or update ${own.length === 1 ? "it" : "them"} if ${own.length === 1 ? "it is" : "they are"} there already:`,
              list(own),
              ...(own.some((path) => path.endsWith("/"))
                ? ["A path that ends in `/` is a folder: write any files in it that you need."]
                : []),
              "Change no other file: nightmill does not take work that does. Later stages and the reviewers read what you write, so write it for them.",
            ].join("\n\n"),
          ]),
    ].join("\n\n");
  }

  /** Whether a run was told that it may ask. */
  /** Whether the run's agent was told it may ask, and that it may propose follow-ups. */
  async #mayAsk(runId: string): Promise<{ ask: boolean; propose: boolean }> {
    const { rows } = await this.#options.pool.query<{
      ask: boolean | null;
      propose: boolean | null;
    }>(
      `select (input->>'ask')::boolean as ask, (input->>'propose')::boolean as propose
       from runs where id = $1`,
      [runId],
    );
    return { ask: rows[0]?.ask === true, propose: rows[0]?.propose === true };
  }

  /** Keeps what the agent proposed; the same title on the same ticket only once. */
  async #propose(
    context: CommandContext,
    runId: string,
    proposals: readonly FollowUpProposal[],
  ): Promise<void> {
    for (const { title, why } of proposals) {
      await this.#options.pool.query(
        `insert into follow_ups (org_id, ticket_id, run_id, title, body) values ($1, $2, $3, $4, $5)
         on conflict do nothing`,
        [context.orgId, context.ticketId, runId, title, why.replaceAll("\0", "")],
      );
    }
  }

  /** Tells the ticket's tracker what the agent asks, so that people see it there too. */
  async #askAround(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    ref: RunRef,
    questions: Question[],
  ): Promise<void> {
    const { publicUrl } = this.#options;
    const where = publicUrl
      ? `[in nightmill](${new URL(`/tickets/${context.ticketId}`, publicUrl).href})`
      : "in nightmill";
    const body = [
      `Before the stage \`${ref.stage}\` starts its work, its agent asks:`,
      questionsMarkdown(questions),
      `Answer ${where}; then the stage runs again with the answers.`,
    ].join("\n\n");
    await project.tracker.comment(ticket.externalId, body).catch((error: unknown) =>
      context.logger.warn("cannot tell the tracker the agent's questions", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      }),
    );
  }

  /** The branch a run got to merge, if it resolves conflicts. */
  async #target(runId: string): Promise<RunInput["target"]> {
    const { rows } = await this.#options.pool.query<{ target: RunInput["target"] | null }>(
      "select input->'target' as target from runs where id = $1",
      [runId],
    );
    return rows[0]?.target ?? undefined;
  }

  /** What the agent of an earlier run was told. */
  async #runInput(runId: string): Promise<RunInput> {
    const { rows } = await this.#options.pool.query<{ input: RunInput | null }>(
      "select input from runs where id = $1",
      [runId],
    );
    const input = rows[0]?.input;
    if (input == null) throw new Error(`what run ${runId} was told is not known`);
    return input;
  }

  /** Where a run of a replay starts: like the original, or for its review at what it made. */
  async #replayBase(
    project: Project,
    context: CommandContext,
    replay: Replay,
    reviews: boolean,
    attempt: number,
  ): Promise<string> {
    if (!reviews) return replay.base;
    const run = await this.#findRun(context.ticketId, { stage: replay.stage, attempt });
    const sha = run && (await this.#options.mirror.result(project.repo, run.id));
    if (sha === undefined) throw new Error("the replay's result is gone");
    return sha;
  }

  async #startRun(
    command: {
      stage: string;
      attempt: number;
      feedback: Feedback[];
      target?: string;
      targetRepository?: string;
      ask?: true;
    },
    context: CommandContext,
  ): Promise<void> {
    const ref: RunRef = { stage: command.stage, attempt: command.attempt };
    const [ticket, project] = await Promise.all([
      this.#ticket(context.ticketId),
      this.#options.projects.get(context.projectId),
    ]);
    const reviewed = this.#reviewedStage(project, ticket, command.stage);
    const assessed = this.#assessedStage(project, ticket, command.stage);
    /** It only looks at the work of this stage. */
    const about = reviewed ?? assessed;
    const onlyLooks = isReviewName(command.stage) || isAssessName(command.stage);
    if (about === undefined && onlyLooks) {
      const reason = "factory.yaml does not ask for one any more";
      await context.submit({ type: "run.failed", ...ref, reason }, AGENT);
      return;
    }
    const configured = this.#stage(project, ticket, command.stage);
    const failover = await this.#failover(context, project, configured, command.attempt);
    const stage = failover === undefined ? configured : { ...configured, model: failover.model };
    const run = await this.#runRow(
      context,
      stage,
      command.attempt,
      policyOf(project, ticket.replay ? null : ticket.task),
      failover?.from,
    );

    // An earlier try of this job got this far; finish what it began.
    if (run.status === "succeeded" && about !== undefined) {
      const reason = "its result was lost when nightmill restarted";
      await context.submit({ type: "run.failed", ...ref, reason }, AGENT);
      return;
    }
    if (run.status === "succeeded") {
      const unchanged = run.resultCommit === null;
      await context.submit(
        { type: "run.succeeded", ...ref, ...(unchanged && { unchanged }) },
        AGENT,
      );
      return;
    }
    if (run.status === "failed" || run.status === "cancelled") {
      await context.submit({ type: "run.failed", ...ref, reason: run.error ?? run.status }, AGENT);
      return;
    }
    const agent = stage.kind === "agent" ? project.agent(stage.agent, stage.model) : undefined;
    // The repository's CI/CD deploys: nightmill starts its pipeline and follows it.
    if (stage.kind === "command" && stage.pipeline !== undefined) {
      if (run.status !== "running" && (await this.#holdIfStopped(context, project, run.id, ref))) {
        return;
      }
      await this.#runPipeline(context, project, ticket, run.id, ref, stage.pipeline);
      return;
    }
    // Another system decides: asked once; its answer comes at the callback.
    if (stage.kind === "external") {
      if (run.status === "running") return;
      if (await this.#holdIfStopped(context, project, run.id, ref)) return;
      await this.#askExternal(context, project, ticket, run.id, ref, stage);
      return;
    }
    if (run.status === "running") {
      const handle = await this.#options.runner.attach?.(run.id).catch(() => undefined);
      if (handle === undefined || run.baseCommit === null) {
        await this.#finish(context, run.id, ref, {
          ok: false,
          reason: "the run was lost when nightmill restarted",
        });
        return;
      }
      context.logger.info("following a run started before a restart", { runId: run.id });
      await this.#follow(context, project, agent, ref, ticket, run.id, run.baseCommit, handle);
      return;
    }

    const { pool } = this.#options;
    if (await this.#holdIfStopped(context, project, run.id, ref)) return;
    // Reviews and risk ratings are not held: a held one would fall to a human.
    if (
      about === undefined &&
      (await this.#holdIfFull(context, project, run.id, ref, agentOf(stage)))
    ) {
      return;
    }
    const usedUp = agent && (await this.#budgetUsedUp(project));
    if (usedUp !== undefined) {
      await pool.query(
        "update runs set status = 'cancelled', error = $2, finished_at = now() where id = $1",
        [run.id, usedUp],
      );
      context.logger.info("holding a run: the budget is used up", { ticketId: context.ticketId });
      await context.submit({ type: "run.held", ...ref, reason: usedUp }, SYSTEM);
      return;
    }
    // A ticket's own limit: only a person lets it spend more.
    const limit = agent === undefined ? null : (project.costRules?.ticketMicroUsd ?? null);
    const overLimit =
      limit === null || about !== undefined
        ? undefined
        : ticketLimitReason(await costSinceAPerson(pool, context.ticketId), limit);
    if (overLimit !== undefined) {
      await pool.query(
        "update runs set status = 'cancelled', error = $2, finished_at = now() where id = $1",
        [run.id, overLimit],
      );
      context.logger.info("holding a run for a person: the ticket reached its cost limit", {
        ticketId: context.ticketId,
      });
      await context.submit({ type: "run.held", ...ref, reason: overLimit, person: true }, SYSTEM);
      return;
    }

    // What a command leaves behind goes nowhere, so its branch is only a name.
    // A check looks at the ticket's work, as tests do.
    const atBranch =
      agent !== undefined ||
      stage.kind === "check" ||
      (stage.kind === "command" && stage.atBranch === true);
    const branch = atBranch ? this.#branch(ticket) : this.#ownBranch(ticket);
    const { mirror, bundles, runner } = this.#options;
    await mirror.sync(project.repo, await project.scm.remote(project.repo));
    // Rework continues the branch the change request shows; a first run starts from the default branch.
    const main = await mirror.head(project.repo, await project.scm.defaultBranch(project.repo));
    if (main === undefined) throw new Error("the repository has no default branch to start from");
    if (await this.#changeIsOver(project, ticket, context)) return;
    const { replay } = ticket;
    let base = ticket.cause?.sha ?? main;
    if (replay !== null) {
      base = await this.#replayBase(project, context, replay, !!reviewed, command.attempt);
    } else if (atBranch) {
      const existing = await mirror.head(project.repo, branch);
      if (existing === undefined && ticket.cause?.change !== undefined) {
        throw new Error(`the pull request's branch ${branch} does not exist`);
      }
      base = existing ?? main;
    }
    // A run that resolves conflicts gets the branch to merge, as it is now; a replay as it was then.
    // A replay changes none of the other repositories, so it merges nothing there either.
    let target: RunInput["target"];
    if (replay !== null && agent && about === undefined) {
      const then = (await this.#runInput(replay.run)).target;
      target = then?.repository === undefined ? then : undefined;
    } else if (command.target !== undefined && agent && about === undefined) {
      const name = command.targetRepository;
      const where =
        name === undefined
          ? project
          : project.related?.find((other) => other.name === name && other.write);
      if (where === undefined) throw new Error(`the project may not change the repository ${name}`);
      if (name !== undefined) await mirror.sync(where.repo, await where.scm.remote(where.repo));
      const sha = await mirror.head(where.repo, command.target);
      if (sha === undefined) throw new Error(`the branch ${command.target} does not exist`);
      target = { branch: command.target, sha, ...(name !== undefined && { repository: name }) };
    }
    // An agent reads the project's other repositories, at the head of their default branches.
    // Where it may change one, it continues the ticket's work there; where it looks at the work,
    // as the suites of a test stage do, it sees what the ticket changed there too.
    const writes =
      stage.kind === "agent" && !stage.verifies && about === undefined && replay === null;
    const looks = replay === null && !writes;
    const atTicket = stage.kind === "command" && stage.atBranch === true;
    const related: RelatedRepo[] = [
      ...(stage.kind === "agent" || atTicket
        ? await this.#related(project, branch, writes ? "write" : looks ? "look" : "read")
        : []),
      // Protected acceptance tests and the like: for suites and deploy steps only, never an agent.
      ...(atTicket ? await this.#hidden(project) : []),
    ];
    const tags: Record<string, string> = {
      ...(target && {
        [target.repository === undefined
          ? conflictTag(target.branch)
          : relatedConflictTag(target.repository, target.branch)]: target.sha,
      }),
      ...Object.fromEntries(related.map(({ tag, sha }) => [tag, sha])),
      ...Object.fromEntries(
        related.flatMap(({ name, base }) => (base ? [[relatedBaseTag(name), base]] : [])),
      ),
    };
    const elsewhere = related.flatMap(({ name, tag, base }) =>
      base ? [{ name, tag, base: relatedBaseTag(name) }] : [],
    );
    const bundle = await bundles.writeInput(
      run.id,
      await mirror.bundle(project.repo, {
        at: base,
        branch,
        ...(Object.keys(tags).length > 0 && { tags }),
        ...(related.length > 0 && { borrow: related.map(({ repo }) => repo) }),
        ...(project.config.history !== undefined && { depth: project.config.history }),
      }),
    );

    const models: string[] = [];
    let invocation: AgentInvocation;
    if (stage.kind === "agent") {
      const told = await this.#prompt(
        project,
        ticket,
        context.ticketId,
        about ?? stage,
        main,
        base,
      );
      // Only a ticket's own run may ask: nobody answers a task or a replay.
      const ask = command.ask && about === undefined && replay === null && ticket.task === null;
      // Proposals go to a task that works on them; without one, nobody would.
      const propose =
        about === undefined &&
        replay === null &&
        ticket.task === null &&
        stage.verifies !== true &&
        project.config.tasks.some(({ on }) => on.type === "follow-ups");
      const notes = [told?.notes, ask && QUESTIONS_NOTE, propose && FOLLOW_UPS_NOTE].filter(
        (note): note is string => typeof note === "string" && note !== "",
      );
      let prompt = told && composePrompt({ ...told, notes: notes.join("\n\n") });
      let { feedback } = command;
      if (told !== undefined && about === undefined) {
        if (replay !== null) feedback = (await this.#runInput(replay.run)).feedback;
        // Postgres takes no NUL in JSON.
        const input = JSON.stringify(
          {
            ...told,
            feedback,
            ...(target && { target }),
            ...(ask && { ask: true }),
            ...(propose && { propose: true }),
            ...(related.some(({ write }) => write) && {
              repositories: Object.fromEntries(
                related.filter(({ write }) => write).map(({ name, sha }) => [name, sha]),
              ),
            }),
          },
          (_, value) => (typeof value === "string" ? value.replaceAll("\0", "") : value),
        );
        await pool.query("update runs set input = $2 where id = $1", [run.id, input]);
      }
      const verifies = stage.verifies === true && about === undefined;
      if (prompt !== undefined && (about !== undefined || verifies)) {
        const file = stage.prompt;
        const instructions =
          file &&
          (builtinPrompt(file) ?? (await mirror.readFile(project.repo, main, repoPath(file))));
        if (file && instructions === undefined)
          throw new Error(`the prompt ${file} does not exist`);
        const start = replay?.start ?? (await mirror.mergeBase(project.repo, main, base));
        if (reviewed !== undefined || verifies) {
          prompt = reviewPrompt({
            assignment: prompt,
            instructions:
              instructions ??
              (verifies
                ? stage.uses
                  ? BUILTIN_STAGES[stage.uses].instructions
                  : DEFAULT_VERIFY_PROMPT
                : DEFAULT_REVIEW_PROMPT),
            base: start,
            elsewhere,
          });
        } else {
          const rules = await this.#rulesRisk(project, ticket, base, main, related);
          prompt = assessPrompt({
            assignment: prompt,
            instructions: instructions ?? DEFAULT_ASSESS_PROMPT,
            base: start,
            rules,
            elsewhere,
          });
        }
      }
      if (prompt === undefined) {
        await this.#finish(context, run.id, ref, {
          ok: false,
          reason:
            "the tracker does not offer this ticket any more: it was closed, or changed by " +
            "someone who may not. Once it is right again, retry it here",
        });
        return;
      }
      const [provider] = stage.model.split("/") as [string];
      models.push(provider);
      const profile = project.agentProfiles?.[stage.agent];
      invocation = project.agent(stage.agent, stage.model).invocation({
        runId: run.id,
        stage: stage.name,
        model: stage.model,
        modelEndpoint: modelEndpoint(provider),
        prompt,
        ...(profile?.instructions !== undefined && { instructions: profile.instructions }),
        ...((about || stage.verifies) && { readOnly: true as const }),
        principles: resolvePrinciples(
          project.config.principles,
          project.config.principles.some((reference) => reference.startsWith("repo://"))
            ? await mirror.files(project.repo, base)
            : [],
        ),
        organizationPrinciples: project.organizationPrinciples,
        organizationSkills: [
          ...project.organizationSkills,
          ...(profile?.skills ?? []).filter(
            (skill) => !project.organizationSkills.some(({ name }) => name === skill.name),
          ),
        ],
        feedback,
        mcpServers: mcpOf(stage, project, about !== undefined).map((server) => ({
          name: server,
          url: mcpEndpoint(server),
        })),
        workspace: WORKSPACE,
        ...(related.length > 0 && {
          repositories: related.map(({ name, repo, tag, write, base }) => ({
            name,
            repository: `${repo.host}/${repo.path}`,
            tag,
            ...(write && { write }),
            ...(base && { base: relatedBaseTag(name) }),
          })),
        }),
      });
    } else if (stage.kind === "check") {
      const builtin = builtinCheckOf(stage.image);
      const image = builtin === undefined ? stage.image : this.#options.checkImages?.[builtin];
      if (image === undefined) {
        // Not worth trying again soon: the deployment lacks the image.
        const reason = `this nightmill has no image for its ${BUILTIN_CHECKS[builtin as BuiltinCheck].title.toLowerCase()}: run ./setup.sh again, or in Kubernetes set it under \`images\` (docs/kubernetes.md)`;
        await this.#finish(context, run.id, ref, { ok: false, reason });
        return;
      }
      const start = await mirror.mergeBase(project.repo, main, base);
      invocation = checkInvocation({
        image,
        command: stage.command,
        home: CHECK_HOME,
        settings: stage.settings,
        task: {
          runId: run.id,
          stage: stage.name,
          workspace: WORKSPACE,
          base: start ?? main,
          failOn: stage.failOn,
        },
      });
      await this.#reportCheck(context, ref, { state: "pending", description: "Checking" });
    } else {
      invocation = {
        image: project.image,
        command: [
          "/bin/sh",
          "-e",
          "-c",
          `${checkOutRelated(related)}${keepRecordings(stage.command, stage.recordings ?? [])}`,
        ],
        env: {
          CI: "true",
          ...(related.length > 0 && { NIGHTMILL_REPOS: `${WORKSPACE}/.git/repos` }),
        },
        files: [],
        egress: [],
      };
      await this.#reportCheck(context, ref, { state: "pending", description: "Running" });
    }
    let { image } = invocation;
    // A check brings its own image; the project's sandbox is for its agents and commands.
    if (project.config.sandbox !== undefined && stage.kind !== "check") {
      const built = await this.#sandboxImage(context, project, run.id, main, image);
      if (!built.ok) {
        await this.#finish(context, run.id, ref, built);
        return;
      }
      image = built.image;
    }
    // Runs that may use the network may also read the project's private registries.
    const registries = stage.network.length > 0 ? [...(project.registries ?? [])] : [];
    const spec: RunSpec = {
      runId: run.id,
      image,
      command: invocation.command,
      env: { ...invocation.env, ...registryEnv(registries) },
      files: invocation.files,
      workspace: { bundle, branch, path: WORKSPACE },
      egress: [
        ...new Set([...resolveHosts(stage.network, project.networks), ...invocation.egress]),
      ],
      models,
      mcp: stage.kind === "agent" ? mcpOf(stage, project, about !== undefined) : [],
      ...(registries.length > 0 && { registries }),
      // The egress proxy holds the run to the models the project may use.
      ...((project.modelLimits?.length ?? 0) > 0 && {
        allowedModels: project.modelLimits?.map((list) => [...list]),
      }),
      about: {
        project: project.slug,
        stage: stage.name,
        agent: stage.kind === "agent" ? stage.agent : "",
        model: stage.kind === "agent" ? stage.model : "",
        task: ticket.task ?? "",
      },
      isolation: this.#options.run.isolation,
      limits: stageLimits(this.#options.run.limits, stage.limits),
      ...this.#registryLogin(image),
    };

    // Its image may have taken a while: a stop set meanwhile still counts.
    if (await this.#holdIfStopped(context, project, run.id, ref)) return;
    const started = await this.#options.pool.query(
      `update runs set status = 'running', started_at = now(), base_commit = $2
       where id = $1 and status = 'queued'`,
      [run.id, base],
    );
    if (started.rowCount === 0) {
      // Cancelled while its image was built.
      await this.#finish(context, run.id, ref, { ok: false, reason: "cancelled", cancelled: true });
      return;
    }
    let handle: RunHandle;
    try {
      handle = await runner.start(spec);
    } catch (error) {
      if (error instanceof RunRejectedError) {
        // Not worth trying again: the same spec is rejected again.
        await this.#finish(context, run.id, ref, { ok: false, reason: error.message });
        return;
      }
      // The runner may be down: let the job be tried again, from the start.
      await this.#options.pool.query(
        "update runs set status = 'queued', started_at = null where id = $1",
        [run.id],
      );
      throw error;
    }
    await this.#follow(context, project, agent, ref, ticket, run.id, base, handle);
  }

  /** The login to pull `image` with, if its registry has one. */
  #registryLogin(image: string): { registryLogin?: RegistryLogin } {
    const registry = imageRegistry(image);
    const login = registry === undefined ? undefined : this.#options.registryLogins?.[registry];
    return login === undefined || registry === undefined
      ? {}
      : { registryLogin: { registry, username: login.username, password: login.password } };
  }

  /**
   * The image the project's Dockerfile describes, on top of the agent's. Like
   * the prompt it comes from the default branch: a run cannot change the
   * sandbox of the next one.
   */
  async #sandboxImage(
    context: CommandContext,
    project: Project,
    runId: string,
    main: string,
    base: string,
  ): Promise<{ ok: true; image: string } | { ok: false; reason: string; cancelled?: boolean }> {
    const { mirror, bundles, runner, run, logs, pool } = this.#options;
    const { sandbox } = project.config;
    if (sandbox === undefined) return { ok: true, image: base };
    if (runner.buildImage === undefined) {
      return { ok: false, reason: "the runner builds no images, but the project has a sandbox" };
    }
    const dockerfile = repoPath(sandbox.dockerfile);
    const buildId = `image-${runId}`;
    // A build that went on while nightmill restarted is followed, not repeated.
    let handle = await runner.attach?.(buildId).catch(() => undefined);
    if (handle === undefined) {
      const { id, archive } = await mirror.archive(project.repo, main, path.dirname(dockerfile));
      try {
        handle = await runner.buildImage({
          buildId,
          project: project.id,
          base,
          context: await bundles.writeContext(runId, archive),
          contextId: id,
          dockerfile: path.basename(dockerfile),
          egress: resolveHosts(sandbox.network, project.networks),
          about: { project: project.slug, stage: "", agent: "", model: "", task: "" },
          isolation: run.isolation,
          limits: { ...run.limits, timeoutSeconds: BUILD_TIMEOUT_SECONDS },
          ...this.#registryLogin(base),
        });
      } catch (error) {
        if (!(error instanceof RunRejectedError)) throw error;
        return { ok: false, reason: `the sandbox image was refused: ${error.message}` };
      }
    }
    context.logger.info("preparing the sandbox image", { runId });

    const last: string[] = [];
    const log = await logs.open(runId);
    try {
      await pool.query("update runs set log_uri = $2 where id = $1", [runId, log.location]);
      for await (const event of handle.events()) {
        if (event.type === "output") {
          await log.write("nightmill", `[image] ${event.line}`);
          if (last.push(event.line) > BUILD_ERROR_LINES) last.shift();
          continue;
        }
        if (event.image !== undefined) return { ok: true, image: event.image };
        await log.write("nightmill", `the image build ended: ${describeEnd(event)}`);
        return {
          ok: false,
          reason: `building the sandbox image failed: ${describeEnd(event)}\n${last.join("\n")}`,
          cancelled: event.reason === "cancelled",
        };
      }
    } finally {
      await log.close();
    }
    return { ok: false, reason: "the runner ended the image build without a result" };
  }

  async #follow(
    context: CommandContext,
    project: Project,
    /** Undefined for a command. */
    agent: AgentRuntime | undefined,
    ref: RunRef,
    ticket: TicketRow,
    runId: string,
    base: string,
    handle: RunHandle,
  ): Promise<void> {
    const usage = { input: 0, output: 0, cost: 0 };
    let result: Extract<AgentEvent, { type: "result" }> | undefined;
    let end: Extract<RunnerEvent, { type: "end" }> | undefined;

    const last: string[] = [];
    // A check is no agent: it reports findings by its own contract.
    const stageHere =
      agent === undefined
        ? this.#pipeline(project, ticket).stages.find(({ name }) => name === ref.stage)
        : undefined;
    const check = stageHere?.kind === "check" ? stageHere : undefined;
    const findings: Finding[] = [];
    let found = 0;
    let checked: Extract<CheckEvent, { type: "result" }> | undefined;
    const log = await this.#options.logs.open(runId);
    try {
      await this.#options.pool.query("update runs set log_uri = $2 where id = $1", [
        runId,
        log.location,
      ]);
      for await (const event of handle.events()) {
        if (event.type === "end") {
          end = event;
          await log.write("nightmill", `the run ended: ${describeEnd(event)}`);
          break;
        }
        await log.write(event.stream, event.line);
        if (check !== undefined && event.stream === "stdout") {
          const parsed = parseCheckLine(event.line);
          if (parsed?.type === "finding") {
            found += 1;
            if (findings.length < MAX_FINDINGS) findings.push(parsed);
            continue;
          }
          if (parsed?.type === "result") {
            checked = parsed;
            continue;
          }
        }
        if (agent === undefined) {
          last.push(event.line.slice(0, MAX_ERROR_LINE));
          if (last.length > COMMAND_ERROR_LINES) last.shift();
          continue;
        }
        if (event.stream !== "stdout") continue;
        for (const parsed of agent.parseLine(event.line)) {
          if (parsed.type === "usage") {
            usage.input +=
              parsed.inputTokens + (parsed.cacheReadTokens ?? 0) + (parsed.cacheWriteTokens ?? 0);
            usage.output += parsed.outputTokens;
            usage.cost += parsed.costMicroUsd ?? 0;
          } else if (parsed.type === "result") {
            result = parsed;
          }
        }
      }
    } finally {
      await log.close();
    }
    // An agent that was stopped has not reported anything. What it used counts all the same.
    const used = end?.usage ?? [];
    const counted = costOf(this.#options.prices ?? {}, used);
    if (counted.estimated.length > 0) {
      context.logger.warn(
        "the run's cost is an estimate: set prices for its models in Models → Prices",
        {
          runId,
          models: counted.estimated,
        },
      );
    }
    const sum = (of: (entry: ModelUsage) => number) =>
      used.reduce((total, entry) => total + of(entry), 0);
    usage.input = Math.max(
      usage.input,
      sum((u) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.cacheWriteLongTokens),
    );
    usage.output = Math.max(
      usage.output,
      sum((u) => u.outputTokens),
    );
    usage.cost = Math.max(usage.cost, counted.microUsd);
    await this.#options.pool.query(
      "update runs set input_tokens = $2, output_tokens = $3, cost_microusd = $4 where id = $1",
      [runId, usage.input, usage.output, Math.round(usage.cost)],
    );

    if (end === undefined) {
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: "the runner ended the run without a result",
      });
      return;
    }
    if (agent === undefined)
      await this.#keepRecordings(context, project, ticket, ref, runId, base, end);
    if (end.reason !== "exited" || end.exitCode !== 0) {
      const how = describeEnd(end);
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: agent
          ? `the agent stopped: ${how}`
          : [`the ${check ? "check" : "command"} failed: ${how}`, ...last].join("\n"),
        cancelled: end.reason === "cancelled",
      });
      return;
    }
    if (check !== undefined) {
      if (checked?.outcome !== "succeeded") {
        // It could not look: that is no finding. It is tried again, then a person looks.
        await this.#finish(context, runId, ref, {
          ok: false,
          reason: checked ? `the check failed: ${checked.summary}` : "the check reported no result",
        });
        return;
      }
      const review = checkVerdict(check, findings);
      await this.#say(context, project, ticket, checkComment(base, check, findings, review));
      const counts = findingCounts(findings);
      const more = found > findings.length ? ` (${found} in all; the log has every one)` : "";
      await this.#finish(context, runId, ref, {
        ok: true,
        summary: `${checked.summary}${counts === "" ? "" : `\n\nFound: ${counts}${more}.`}`,
        review,
      });
      return;
    }
    if (agent === undefined) {
      await this.#finish(context, runId, ref, { ok: true, summary: "The command succeeded." });
      return;
    }
    if (result?.outcome !== "succeeded") {
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: result ? `the agent failed: ${result.summary}` : "the agent reported no result",
      });
      return;
    }
    if (this.#reviewedStage(project, ticket, ref.stage) !== undefined) {
      await this.#finishReview(context, project, ticket, runId, ref, base, result.summary);
      return;
    }
    const verification = this.#pipeline(project, ticket).stages.find(
      (stage) => stage.name === ref.stage && stage.kind === "agent" && stage.verifies,
    );
    if (verification !== undefined) {
      const check =
        verification.kind === "agent" && verification.uses
          ? BUILTIN_STAGES[verification.uses].title
          : undefined;
      await this.#finishReview(
        context,
        project,
        ticket,
        runId,
        ref,
        base,
        result.summary,
        check ?? true,
      );
      return;
    }
    if (this.#assessedStage(project, ticket, ref.stage) !== undefined) {
      await this.#finishAssessment(context, project, ticket, runId, ref, base, result.summary);
      return;
    }
    const may = await this.#mayAsk(runId);
    if (may.propose) {
      const { proposals, rest } = parseFollowUps(result.summary);
      await this.#propose(context, runId, proposals);
      // The pull request and the history get the summary without them.
      result = { ...result, summary: rest };
    }
    const questions = may.ask ? parseQuestions(result.summary) : undefined;
    if (questions !== undefined) {
      // What it may have changed is left out: it asked before it knew.
      await this.#askAround(context, project, ticket, ref, questions);
      await this.#finish(context, runId, ref, { ok: true, questions, summary: result.summary });
      return;
    }
    if (end.resultBundle === undefined) {
      await this.#finish(context, runId, ref, { ok: false, reason: "the run left no result" });
      return;
    }

    let sha: string;
    let elsewhere: Record<string, string> = {};
    try {
      const bases = (await this.#runInput(runId).catch(() => undefined))?.repositories ?? {};
      const imported = await this.#options.mirror.importResults(project.repo, {
        runId,
        bundle: await this.#options.bundles.read(end.resultBundle),
        branch: this.#branch(ticket),
        base,
        others: (project.related ?? []).flatMap(({ name, repo, write }) => {
          const at = bases[name];
          return write && at !== undefined ? [{ name, repo, base: at }] : [];
        }),
      });
      sha = imported.sha;
      elsewhere = imported.others;
    } catch (error) {
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: `the result was refused: ${errorMessage(error)}`,
      });
      return;
    }
    const dropElsewhere = async () => {
      for (const { name, repo } of project.related ?? []) {
        if (name in elsewhere) await this.#options.mirror.dropResult(repo, runId).catch(() => {});
      }
    };
    // Tests people wrote, and the like: no agent changes them, however it reasons.
    const changedHere = await this.#options.mirror.changedPaths(project.repo, base, sha);
    const touched = changedHere.filter((path) => isProtected(project.config, path));
    if (touched.length > 0) {
      await this.#options.mirror.dropResult(project.repo, runId);
      await dropElsewhere();
      const named = touched
        .slice(0, 5)
        .map((path) => `\`${path}\``)
        .join(", ");
      const more = touched.length > 5 ? ` and ${touched.length - 5} more` : "";
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: `the run changed protected paths, which no agent may change: ${named}${more}`,
      });
      return;
    }
    // A stage that delivers documents changes nothing else; a merge brings in what others changed.
    const delivered = deliveredPaths(
      this.#stage(project, ticket, ref.stage),
      branchSegment(ticket.externalId),
    );
    if (delivered.length > 0 && (await this.#target(runId)) === undefined) {
      const changed = await this.#options.mirror.changedPaths(project.repo, base, sha);
      const others = [
        ...changed.filter((path) => !isDelivered(path, delivered)),
        ...Object.keys(elsewhere).map((name) => `the repository ${name}`),
      ];
      if (others.length > 0) {
        await this.#options.mirror.dropResult(project.repo, runId);
        await dropElsewhere();
        const named = others
          .slice(0, 5)
          .map((path) => `\`${path}\``)
          .join(", ");
        const more = others.length > 5 ? ` and ${others.length - 5} more` : "";
        await this.#finish(context, runId, ref, {
          ok: false,
          reason: `the stage delivers only ${delivered.map((path) => `\`${path}\``).join(", ")}, but the run also changed ${named}${more}`,
        });
        return;
      }
    }
    // A run that resolves conflicts has to merge its target. If it keeps its own side,
    // the merge commit changes no file and is still the work.
    const target = await this.#target(runId);
    if (target !== undefined) {
      const there =
        target.repository === undefined
          ? { repo: project.repo, sha }
          : {
              repo: project.related?.find(({ name }) => name === target.repository)?.repo,
              sha: elsewhere[target.repository],
            };
      const merged =
        there.repo !== undefined &&
        there.sha !== undefined &&
        (await this.#options.mirror.mergeBase(there.repo, target.sha, there.sha)) === target.sha;
      if (!merged) {
        await this.#options.mirror.dropResult(project.repo, runId);
        await dropElsewhere();
        const reason = `the run did not merge ${target.branch}${target.repository === undefined ? "" : ` in ${target.repository}`}`;
        await this.#finish(context, runId, ref, { ok: false, reason });
        return;
      }
    }
    const nothingHere =
      sha === base ||
      (target === undefined &&
        (await this.#options.mirror.changedPaths(project.repo, base, sha)).length === 0);
    // A task may find nothing to do. But if a reviewer asked for changes, there was something.
    const { rowCount: earlier } = nothingHere
      ? await this.#options.pool.query(
          "select 1 from runs where ticket_id = $1 and result_commit is not null limit 1",
          [context.ticketId],
        )
      : { rowCount: 0 };
    if (nothingHere && Object.keys(elsewhere).length > 0) {
      // The work on the others goes with the ticket's pull request here, so there has to be one.
      if (earlier !== 0) {
        await this.#finish(context, runId, ref, { ok: true, sha, summary: result.summary });
        return;
      }
      await this.#options.mirror.dropResult(project.repo, runId);
      await dropElsewhere();
      const names = Object.keys(elsewhere).join(", ");
      await this.#finish(context, runId, ref, {
        ok: false,
        reason: `the run changed only ${names}: a ticket's work starts in this repository, and its pull request takes the others along`,
      });
      return;
    }
    if (nothingHere) {
      await this.#options.mirror.dropResult(project.repo, runId);
      // Someone pushed to the branch after nightmill published it, such as a developer who took
      // the ticket over. What they pushed is the work then: it is published, reviewed and decided.
      if (target === undefined && (await this.#pushedOutside(context.ticketId, base))) {
        await this.#finish(context, runId, ref, { ok: true, sha: base, summary: result.summary });
        return;
      }
      if ((ticket.task !== null || ticket.replay !== null) && earlier === 0) {
        await this.#finish(context, runId, ref, { ok: true, summary: result.summary });
        return;
      }
      await this.#finish(context, runId, ref, { ok: false, reason: "the run changed nothing" });
      return;
    }
    await this.#finish(context, runId, ref, { ok: true, sha, summary: result.summary });
  }

  /** Whether `base`, where a run started, is not what nightmill published of the ticket last. */
  async #pushedOutside(ticketId: string, base: string): Promise<boolean> {
    const { rows } = await this.#options.pool.query<{ sha: string | null }>(
      `select e.payload->'event'->'change'->>'sha' as sha from ticket_events e
       where e.ticket_id = $1 and e.type = 'change.published' and e.payload->'event' ? 'change'
         and not e.payload ? 'ignored'
       order by e.id desc limit 1`,
      [ticketId],
    );
    const published = rows[0]?.sha;
    return published != null && published !== base;
  }

  async #finishReview(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    runId: string,
    ref: RunRef,
    sha: string,
    answer: string,
    /**
     * Of a stage that verifies the acceptance criteria, rather than an agent
     * review; or the title of the built-in stage that checked.
     */
    verification?: true | string,
  ): Promise<void> {
    const verdict = parseVerdict(answer);
    if (verdict === undefined) {
      const reason = "the agent's answer has no valid verdict";
      await this.#finish(context, runId, ref, { ok: false, reason });
      return;
    }
    const review = {
      ...verdict,
      ...(verification === true && { verification }),
      ...(typeof verification === "string" && { check: verification }),
    };
    await this.#say(context, project, ticket, reviewComment(sha, review));
    await this.#finish(context, runId, ref, { ok: true, summary: answer, review });
  }

  async #finishAssessment(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    runId: string,
    ref: RunRef,
    sha: string,
    answer: string,
  ): Promise<void> {
    const rated = parseRating(answer);
    if (rated === undefined) {
      const reason = "the agent's answer has no valid rating";
      await this.#finish(context, runId, ref, { ok: false, reason });
      return;
    }
    const { repo, scm } = project;
    const main = await this.#options.mirror.head(repo, await scm.defaultBranch(repo));
    if (main === undefined) throw new Error("the repository has no default branch");
    // As the agent saw it: with the ticket's work in the other repositories.
    const related =
      ticket.replay === null ? await this.#related(project, this.#branch(ticket), "look") : [];
    const risk = rateRisk(await this.#rulesRisk(project, ticket, sha, main, related), rated);
    await this.#say(context, project, ticket, riskNote(risk));
    await this.#finish(context, runId, ref, { ok: true, summary: answer, risk });
  }

  /** Comments on the ticket's pull request. Nothing depends on it: it is in nightmill as well. */
  async #say(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    text: string,
  ): Promise<void> {
    if (ticket.replay !== null) return;
    try {
      const { repo, scm } = project;
      const id =
        ticket.cause?.change?.id ?? (await scm.findChangeRequest(repo, this.#branch(ticket)))?.id;
      if (id !== undefined) await scm.comment(repo, id, text);
    } catch (error) {
      context.logger.warn("cannot comment on the pull request", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      });
    }
  }

  /** One span per run; all runs of a ticket are one trace, whose id is the ticket's. */
  #trace(run: FinishedRun | undefined): void {
    const { tracer } = this.#options;
    if (tracer === undefined || run === undefined) return;
    tracer.record({
      traceId: run.ticketId.replaceAll("-", ""),
      name: `run ${run.stage}`,
      kind: SPAN_KIND.internal,
      start: run.startedAt,
      end: run.finishedAt,
      attributes: {
        "nightmill.project": run.project ?? undefined,
        "nightmill.ticket": run.externalId ?? undefined,
        "nightmill.stage": run.stage,
        "nightmill.attempt": run.attempt,
        "nightmill.run.id": run.id,
        "nightmill.run.status": run.status,
        "nightmill.cost_usd": Number(run.costMicroUsd) / 1_000_000,
        "gen_ai.request.model": run.model ?? undefined,
        "gen_ai.usage.input_tokens": Number(run.inputTokens),
        "gen_ai.usage.output_tokens": Number(run.outputTokens),
      },
      ...(run.status === "failed" ? { error: run.error ?? "failed" } : {}),
    });
  }

  /** Asks the system of an `external` stage; the run waits, with no sandbox, for its answer. */
  async #askExternal(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    runId: string,
    ref: RunRef,
    stage: ExternalStage,
  ): Promise<void> {
    const { publicUrl, stageSecret, pool, mirror } = this.#options;
    const fail = (reason: string) => this.#finish(context, runId, ref, { ok: false, reason });
    const { system } = stage;
    const answerBy = new Date(Date.now() + stage.answerWithin * 3_600_000);
    const waiting = async (external: ExternalState, what: string) => {
      await pool.query(
        `update runs set status = 'running', started_at = now(), external = $2
         where id = $1 and status = 'queued'`,
        [runId, external],
      );
      await this.#reportCheck(context, ref, {
        state: "pending",
        description: `Waiting for ${what}`,
      });
      context.logger.info("asked another system, and waits for its answer", {
        runId,
        system: system.kind,
        host: external.host,
      });
    };
    const base = {
      system: system.kind,
      sentAt: new Date().toISOString(),
      answerBy: answerBy.toISOString(),
    };

    if (system.kind === "pipeline") {
      let started: { id: string; url: string };
      try {
        started = await this.#startPipeline(project, ticket, system.pipeline);
      } catch (error) {
        if (isRateLimited(error)) throw error;
        return fail(errorMessage(error));
      }
      const external = { ...base, host: project.repo.host, ref: started.id, url: started.url };
      await waiting(external, "the pipeline's reviewers");
      return;
    }

    if (publicUrl === undefined && system.kind === "webhook") {
      return fail(
        "nightmill has no public address (`http.publicUrl`), so the other system has nowhere to answer",
      );
    }
    const secret = await stageSecret?.(system.secret).catch(() => undefined);
    if (secret === undefined) {
      return fail(
        `the secret \`stages_${system.secret}\` is not set: set it under Settings → Secrets`,
      );
    }
    const branch = this.#branch(ticket);
    const change =
      ticket.cause?.change ??
      (await project.scm.findChangeRequest(project.repo, branch).catch(() => undefined));
    const commit = (await mirror.head(project.repo, branch).catch(() => undefined)) ?? null;
    const address = publicUrl ?? "https://nightmill.invalid";
    const request: ExternalRequest = {
      type: "stage.waiting",
      version: 1,
      run: runId,
      stage: stage.name,
      attempt: ref.attempt,
      project: project.slug,
      ticket: {
        id: context.ticketId,
        key: ticket.externalId,
        title: ticket.title,
        url: ticket.url,
        link: new URL(`/tickets/${context.ticketId}`, address).href,
      },
      change: { branch, commit, pullRequest: change?.url ?? null },
      settings: stage.settings,
      answer: {
        url: new URL(`/api/v1/hooks/stages/${runId}`, address).href,
        by: answerBy.toISOString(),
      },
    };
    const host = new URL(system.url).host;
    if (system.kind === "webhook") {
      const refused = await sendExternal(system.url, secret.reveal(), request, this.#options.fetch);
      if (refused !== undefined) return fail(refused);
      await waiting({ ...base, host }, host);
      return;
    }
    let opened: Opened;
    try {
      opened =
        system.kind === "jira"
          ? await jiraApproval.open(system, secret, request, this.#options.fetch)
          : await serviceNowApproval.open(system, secret, request, this.#options.fetch);
    } catch (error) {
      return fail(`could not open the approval: ${errorMessage(error)}`);
    }
    await waiting(
      { ...base, host, ref: opened.ref, url: opened.url, label: opened.label },
      opened.label,
    );
    await this.#say(
      context,
      project,
      ticket,
      `\`${stage.name}\` waits for approval in ${system.kind === "jira" ? "Jira" : "ServiceNow"}: [${opened.label}](${opened.url}).`,
    );
  }

  /**
   * The answer of an `external` stage's system, at the run's callback: taken
   * once, signed with the stage's secret, while the run waits. Says why not.
   */
  async answerExternal(
    store: TicketStore,
    runId: string,
    delivery: { timestamp?: string; signature?: string; body: Buffer },
  ): Promise<{ ok: true } | { ok: false; status: 400 | 401 | 409; reason: string }> {
    const refused = {
      ok: false,
      status: 401,
      reason: "the answer is not signed for this run",
    } as const;
    if (!/^[0-9a-f-]{36}$/.test(runId)) return refused;
    const { pool, stageSecret } = this.#options;
    const { rows } = await pool.query<{
      ticketId: string;
      projectId: string;
      stage: string;
      attempt: number;
      external: ExternalState | null;
    }>(
      `select r.ticket_id as "ticketId", t.project_id as "projectId", r.stage, r.attempt, r.external
       from runs r join tickets t on t.id = r.ticket_id where r.id = $1`,
      [runId],
    );
    const run = rows[0];
    if (run === undefined || run.external === null) return refused;
    const stage = await this.#externalStage(run.projectId, run.ticketId, run.stage);
    // Only an address answers here; Jira, ServiceNow and pipelines are looked at.
    if (stage?.system.kind !== "webhook") return refused;
    const secret = await stageSecret?.(stage.system.secret).catch(() => undefined);
    if (
      secret === undefined ||
      !externallySigned(secret.reveal(), delivery.timestamp, delivery.signature, delivery.body)
    ) {
      return refused;
    }
    let answer: ExternalAnswer;
    try {
      answer = ExternalAnswerSchema.parse(JSON.parse(delivery.body.toString("utf8")));
    } catch {
      return {
        ok: false,
        status: 400,
        reason: "the answer is not `{ run, outcome, comment?, by?, url? }`",
      };
    }
    // Signed for another run of the same secret: not for this one.
    if (answer.run !== runId) return refused;
    const taken = await this.#takeAnswer(store, { id: runId, ...run }, answer);
    if (!taken) {
      return { ok: false, status: 409, reason: "the run does not wait for an answer any more" };
    }
    return { ok: true };
  }

  async #externalStage(
    projectId: string,
    ticketId: string,
    name: string,
  ): Promise<ExternalStage | undefined> {
    try {
      const project = await this.#options.projects.get(projectId);
      const stage = this.#stage(project, await this.#ticket(ticketId), name);
      return stage.kind === "external" ? stage : undefined;
    } catch {
      return undefined;
    }
  }

  /** Takes a decision, once and only while the run waits; false if it came too late. */
  async #takeAnswer(
    store: TicketStore,
    run: { id: string; ticketId: string; stage: string; attempt: number },
    answer: Omit<ExternalAnswer, "run">,
  ): Promise<boolean> {
    const approved = answer.outcome === "approved";
    const summary = [
      `${approved ? "Approved" : "Rejected"}${answer.by ? ` by ${answer.by}` : ""}`,
      answer.comment,
      answer.url,
    ]
      .filter(Boolean)
      .join("\n");
    const taken = await this.#options.pool.query(
      `update runs set status = 'succeeded', finished_at = now() where id = $1 and status = 'running'`,
      [run.id],
    );
    if (taken.rowCount === 0) return false;
    await store.submit(
      run.ticketId,
      {
        type: "run.succeeded",
        stage: run.stage,
        attempt: run.attempt,
        summary: summary.slice(0, 20_000),
        review: { approved, feedback: answerFeedback(run.stage, answer) },
      },
      AGENT,
    );
    return true;
  }

  /**
   * `external` stages nightmill looks at, Jira, ServiceNow and pipelines: each
   * at most once a minute, by one server, until it is decided.
   */
  async #lookExternal(store: TicketStore): Promise<void> {
    const { pool, logger, stageSecret, fetch: fetcher } = this.#options;
    const { rows } = await pool.query<{
      id: string;
      ticketId: string;
      projectId: string;
      stage: string;
      attempt: number;
      external: ExternalState;
    }>(
      `update runs r set external = r.external || jsonb_build_object('lookedAt', now())
       from tickets t
       where t.id = r.ticket_id and r.status = 'running' and r.external ? 'ref'
         and coalesce((r.external->>'lookedAt')::timestamptz, 'epoch') < now() - interval '50 seconds'
       returning r.id, r.ticket_id as "ticketId", t.project_id as "projectId", r.stage, r.attempt,
         r.external`,
    );
    for (const run of rows) {
      const ref = run.external.ref as string;
      const fail = async (reason: string) => {
        const failed = await pool.query(
          `update runs set status = 'failed', finished_at = now(), error = $2
           where id = $1 and status = 'running'`,
          [run.id, reason],
        );
        if ((failed.rowCount ?? 0) > 0) {
          await store.submit(
            run.ticketId,
            { type: "run.failed", stage: run.stage, attempt: run.attempt, reason },
            AGENT,
          );
        }
      };
      try {
        const stage = await this.#externalStage(run.projectId, run.ticketId, run.stage);
        if (stage === undefined) {
          await fail(`the stage \`${run.stage}\` asks no other system any more`);
          continue;
        }
        const { system } = stage;
        if (system.kind === "webhook") continue;
        if (system.kind === "pipeline") {
          const project = await this.#options.projects.get(run.projectId);
          const pipeline = await project.scm.pipeline?.(project.repo, ref);
          if (pipeline === undefined) continue;
          const url = run.external.url;
          if (pipeline.state === "succeeded") {
            await this.#takeAnswer(store, run, { outcome: "approved", ...(url && { url }) });
          } else if (pipeline.state === "failed") {
            await this.#takeAnswer(store, run, {
              outcome: "rejected",
              comment:
                "The pipeline failed, or its environment's reviewers rejected the deployment.",
              ...(url && { url }),
            });
          } else if (pipeline.state === "cancelled") {
            await fail("the pipeline was cancelled");
          }
          continue;
        }
        const secret = await stageSecret?.(system.secret).catch(() => undefined);
        if (secret === undefined) continue;
        const looked =
          system.kind === "jira"
            ? await jiraApproval.look(system, secret, ref, fetcher)
            : await serviceNowApproval.look(system, secret, ref, fetcher);
        if (looked.outcome !== undefined) {
          const url = run.external.url;
          await this.#takeAnswer(store, run, {
            outcome: looked.outcome,
            ...(looked.comment !== undefined && { comment: looked.comment }),
            ...(looked.by !== undefined && { by: looked.by }),
            ...(url && { url }),
          });
        }
      } catch (error) {
        if (error instanceof ApprovalError && error.final) {
          await fail(`${run.external.label ?? "the approval"} is gone: ${error.message}`).catch(
            () => {},
          );
          continue;
        }
        // A hiccup there: look again in a minute.
        logger.warn("cannot look at an external stage's approval", {
          runId: run.id,
          reason: errorMessage(error),
        });
      }
    }
  }

  /** `external` stages whose answer did not come in time: their runs fail, and a person looks. */
  async #overdueExternal(store: TicketStore): Promise<void> {
    const { rows } = await this.#options.pool.query<{
      id: string;
      ticketId: string;
      stage: string;
      attempt: number;
      host: string;
    }>(
      `update runs set status = 'failed', finished_at = now(),
         error = 'no answer from ' || (external->>'host') || ' in time'
       where status = 'running' and external is not null
         and (external->>'answerBy')::timestamptz < now()
       returning id, ticket_id as "ticketId", stage, attempt, external->>'host' as host`,
    );
    for (const run of rows) {
      const reason = `no answer from ${run.host} in time`;
      await store
        .submit(
          run.ticketId,
          { type: "run.failed", stage: run.stage, attempt: run.attempt, reason },
          AGENT,
        )
        .catch((error: unknown) =>
          this.#options.logger.warn("cannot tell a ticket that its answer did not come", {
            runId: run.id,
            reason: errorMessage(error),
          }),
        );
    }
  }

  /** Starts a pipeline of the repository's CI/CD at the step's ref; throws why it could not. */
  async #startPipeline(
    project: Project,
    ticket: TicketRow,
    step: PipelineStep,
  ): Promise<{ id: string; url: string; ref: string; commit: string }> {
    const { mirror } = this.#options;
    const { scm, repo } = project;
    if (scm.startPipeline === undefined || scm.pipeline === undefined) {
      throw new Error(`${repo.host} cannot start pipelines`);
    }
    const branch = this.#branch(ticket);
    const at =
      step.ref === "branch"
        ? branch
        : step.ref === "default"
          ? await scm.defaultBranch(repo)
          : step.ref;
    await mirror.sync(repo, await scm.remote(repo));
    const commit = (await mirror.head(repo, at)) ?? "";
    const inputs = Object.fromEntries(
      Object.entries(step.inputs).map(([key, value]) => [
        key,
        value
          .replaceAll("<ticket>", branchSegment(ticket.externalId))
          .replaceAll("<branch>", branch)
          .replaceAll("<commit>", commit),
      ]),
    );
    try {
      const run = await scm.startPipeline(repo, {
        ...(step.workflow !== undefined && { workflow: step.workflow }),
        ref: at,
        inputs,
      });
      return { id: run.id, url: run.url, ref: at, commit };
    } catch (error) {
      if (isRateLimited(error)) throw error;
      throw new Error(`could not start the pipeline: ${errorMessage(error)}`);
    }
  }

  /**
   * Starts the pipeline once (its id is kept, so a restart follows the same
   * one), then asks the host how it goes until it ends or its time is up.
   */
  async #runPipeline(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    runId: string,
    ref: RunRef,
    step: PipelineStep,
  ): Promise<void> {
    const { pool } = this.#options;
    const { scm, repo } = project;
    if (scm.startPipeline === undefined || scm.pipeline === undefined) {
      const reason = `${repo.host} cannot start pipelines: deploy with a \`command\` instead`;
      await this.#finish(context, runId, ref, { ok: false, reason });
      return;
    }
    const { rows } = await pool.query<{
      pipeline: { id: string; url: string } | null;
      startedAt: Date | null;
    }>(`select pipeline, started_at as "startedAt" from runs where id = $1`, [runId]);
    let started = rows[0]?.pipeline ?? null;
    let since = rows[0]?.startedAt ?? new Date();
    if (started === null) {
      let run: { id: string; url: string; ref: string; commit: string };
      try {
        run = await this.#startPipeline(project, ticket, step);
      } catch (error) {
        if (isRateLimited(error)) throw error;
        await this.#finish(context, runId, ref, { ok: false, reason: errorMessage(error) });
        return;
      }
      started = { id: run.id, url: run.url };
      since = new Date();
      await pool.query(
        `update runs set status = 'running', started_at = now(), pipeline = $2 where id = $1`,
        [runId, { id: run.id, url: run.url, ref: run.ref, commit: run.commit }],
      );
      context.logger.info("started a pipeline of the repository's CI/CD", {
        runId,
        url: run.url,
      });
    } else {
      context.logger.info("following a pipeline started before a restart", { runId });
    }
    const until = since.getTime() + step.timeout * 60_000;
    for (;;) {
      const status = await pool.query<{ status: string }>("select status from runs where id = $1", [
        runId,
      ]);
      // Cancelled meanwhile, such as with its ticket: the pipeline is the CI's to stop.
      if (status.rows[0]?.status !== "running") return;
      let state: string | undefined;
      try {
        state = (await scm.pipeline(repo, started.id)).state;
      } catch (error) {
        // A hiccup of the host: ask again at the next round.
        context.logger.warn("cannot ask the host about a pipeline", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (state === "succeeded") {
        const summary = `the pipeline succeeded: ${started.url}`;
        await this.#finish(context, runId, ref, { ok: true, summary });
        return;
      }
      if (state === "failed" || state === "cancelled") {
        const reason = `the pipeline ${state === "failed" ? "failed" : "was cancelled"}: ${started.url}`;
        await this.#finish(context, runId, ref, { ok: false, reason });
        return;
      }
      if (Date.now() > until) {
        const reason = `the pipeline did not finish within ${step.timeout} minutes: ${started.url}`;
        await this.#finish(context, runId, ref, { ok: false, reason });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.#pipelinePoll));
    }
  }

  async #finish(
    context: CommandContext,
    runId: string,
    ref: RunRef,
    outcome: /** Without a commit there was nothing to do. */
      | { ok: true; sha?: string; summary: string; review?: AgentVerdict; risk?: Risk }
      /** The agent asked instead. */
      | { ok: true; questions: Question[]; summary: string }
      | { ok: false; reason: string; cancelled?: boolean },
  ): Promise<void> {
    const status = outcome.ok ? "succeeded" : outcome.cancelled ? "cancelled" : "failed";
    const finished = await this.#options.pool.query<FinishedRun>(
      `update runs set status = $2, finished_at = now(), error = $3, result_commit = $4,
         started_at = coalesce(started_at, now())
       where id = $1
       returning ${FINISHED_RUN}`,
      [
        runId,
        status,
        outcome.ok ? null : withProviderHint(outcome.reason),
        outcome.ok && "sha" in outcome ? (outcome.sha ?? null) : null,
      ],
    );
    this.#trace(finished.rows[0]);
    await this.#options.bundles.remove?.(runId).catch(() => {});
    await this.#reportCheck(context, ref, {
      state: outcome.ok ? "passed" : "failed",
      // Only the first line: the rest may be output, and everyone can read this.
      description: outcome.ok ? "Passed" : (outcome.reason.split("\n")[0] ?? ""),
    });
    if (outcome.ok && "questions" in outcome) {
      await context.submit({ type: "run.asked", ...ref, questions: outcome.questions }, AGENT);
    } else if (outcome.ok) {
      await context.submit(
        {
          type: "run.succeeded",
          ...ref,
          summary: outcome.summary.slice(0, 20_000),
          ...(outcome.review && { review: outcome.review }),
          ...(outcome.risk && { risk: outcome.risk }),
          ...(outcome.sha === undefined &&
            !outcome.review &&
            !outcome.risk && { unchanged: true as const }),
        },
        AGENT,
      );
    } else {
      // Stopped by an emergency stop: the ticket waits for it to be lifted, rather than fail.
      const stop =
        outcome.cancelled === true
          ? await this.#stopFor(await this.#options.projects.get(context.projectId))
          : undefined;
      if (stop !== undefined) {
        await context.submit({ type: "run.held", ...ref, reason: stopReason(stop) }, SYSTEM);
        return;
      }
      await context.submit({ type: "run.failed", ...ref, reason: outcome.reason }, AGENT);
    }
  }

  /** Why the project may not start a run now for its budgets, its own or above it. */
  async #budgetUsedUp(project: Project): Promise<string | undefined> {
    const { pool } = this.#options;
    return (
      (await budgetUsedUp(pool, project.id, project.budget)) ??
      (await sharedBudgetUsedUp(pool, project.sharedBudgets))
    );
  }

  async #stopFor(project: Project): Promise<Stop | undefined> {
    return this.#options.stops?.covering(project);
  }

  /** Holds a run that is about to start while a stop covers its project; true if it did. */
  async #holdIfStopped(
    context: CommandContext,
    project: Project,
    runId: string,
    ref: RunRef,
  ): Promise<boolean> {
    const stop = await this.#stopFor(project);
    if (stop === undefined) return false;
    const reason = stopReason(stop);
    await this.#options.pool.query(
      "update runs set status = 'cancelled', error = $2, finished_at = now() where id = $1",
      [runId, reason],
    );
    context.logger.info("holding a run: its runs are stopped", { ticketId: context.ticketId });
    await context.submit({ type: "run.held", ...ref, reason }, SYSTEM);
    return true;
  }

  /**
   * Holds a run that is about to start while its project, or one of its
   * groups, runs as many at once as it may; true if it did. Runs that began
   * before it count, so of two that start together the later one waits.
   */
  async #holdIfFull(
    context: CommandContext,
    project: Project,
    runId: string,
    ref: RunRef,
    /** The run's agent, whose own limit counts too, over all projects. */
    agent: string | undefined,
  ): Promise<boolean> {
    const agentMax = agent === undefined ? undefined : project.agentRunLimits?.[agent];
    const limits = [
      ...(project.runLimits ?? []).map((limit) => ({
        ...limit,
        count: () => this.#activeRuns(limit.projects, runId),
      })),
      ...(agent !== undefined && agentMax !== undefined
        ? [
            {
              scope: `agent ${agent}`,
              max: agentMax,
              count: () => this.#activeAgentRuns(agent, runId),
            },
          ]
        : []),
    ];
    for (const limit of limits) {
      const active = await limit.count();
      if (active < limit.max) continue;
      const reason = `waits for a free run: ${limit.scope} runs at most ${limit.max} at a time`;
      await this.#options.pool.query(
        "update runs set status = 'cancelled', error = $2, finished_at = now() where id = $1",
        [runId, reason],
      );
      context.logger.info("holding a run: its limit of runs at once is reached", {
        ticketId: context.ticketId,
        scope: limit.scope,
      });
      await context.submit({ type: "run.held", ...ref, reason }, SYSTEM);
      return true;
    }
    return false;
  }

  /**
   * The runs of these projects that wait for the runner or go on, of tickets
   * still at work. With `before`, only those that began before that run. Not
   * those that wait for another system's answer: they hold no sandbox.
   */
  async #activeRuns(projects: readonly string[], before?: string): Promise<number> {
    const { rows } = await this.#options.pool.query<{ count: number }>(
      `select count(*)::int as count from runs r
       join tickets t on t.id = r.ticket_id join projects p on p.id = t.project_id
       left join runs own on own.id = $2
       where p.slug = any($1) and r.status in ('queued', 'running') and t.status = 'running'
         and r.external is null
         and ($2::uuid is null or (r.id <> own.id and (r.created_at, r.id) < (own.created_at, own.id)))`,
      [projects, before ?? null],
    );
    return rows[0]?.count ?? 0;
  }

  /** The same for an agent's runs, in all projects: those that began before `before`. */
  async #activeAgentRuns(agent: string, before: string): Promise<number> {
    const { rows } = await this.#options.pool.query<{ count: number }>(
      `select count(*)::int as count from runs r
       join tickets t on t.id = r.ticket_id
       join runs own on own.id = $2
       where r.agent_runtime = $1 and r.status in ('queued', 'running') and t.status = 'running'
         and r.external is null and r.id <> own.id and (r.created_at, r.id) < (own.created_at, own.id)`,
      [agent, before],
    );
    return rows[0]?.count ?? 0;
  }

  /**
   * Stops what runs now in the projects a stop covers. Their tickets wait, as
   * those whose runs would start; they go on once it is lifted.
   */
  async stopRuns(covered: (project: Project) => boolean): Promise<number> {
    const { pool, runner, projects } = this.#options;
    const ids = (await projects.list()).filter(covered).map(({ id }) => id);
    if (ids.length === 0) return 0;
    const { rows } = await pool.query<{ id: string; status: string }>(
      `select r.id, r.status::text as status from runs r join tickets t on t.id = r.ticket_id
       where t.project_id = any($1) and r.status in ('queued', 'running')`,
      [ids],
    );
    let stopped = 0;
    for (const { id, status } of rows) {
      if (status === "queued") {
        // Only one whose image is built: the others are held when their job starts them.
        const build = await runner.attach?.(`image-${id}`).catch(() => undefined);
        if (build === undefined) continue;
        await pool.query(
          "update runs set status = 'cancelled' where id = $1 and status = 'queued'",
          [id],
        );
        await build.cancel();
      } else {
        const handle = await runner.attach?.(id).catch(() => undefined);
        if (handle === undefined) continue;
        await handle.cancel();
      }
      stopped++;
    }
    return stopped;
  }

  /** Tells the channels that a ticket waits for a person. Never keeps the report from going on. */
  async #notify(project: Project, ticket: TicketRow, context: CommandContext): Promise<void> {
    const { notifier, push, pool, publicUrl } = this.#options;
    if ((notifier === undefined || !notifier.any) && push === undefined) return;
    try {
      const { rows } = await pool.query<{ state: TicketState }>(
        `select payload->'state' as state from ticket_events
         where ticket_id = $1 and payload ? 'state' order by id desc limit 1`,
        [context.ticketId],
      );
      const state = rows[0]?.state;
      if (state === undefined) return;
      const waiting = waitingOf(this.#pipeline(project, ticket), state);
      if (waiting === undefined) return;
      const message: Waiting = {
        project: project.slug,
        ticket: {
          id: context.ticketId,
          externalId: ticket.externalId,
          title: ticket.title,
          url: ticket.url,
        },
        stage: state.stage ?? null,
        ...waiting,
        link: publicUrl ? new URL(`/tickets/${context.ticketId}`, publicUrl).href : null,
      };
      await Promise.all([
        notifier?.any ? notifier.send(message) : undefined,
        push?.waiting(message),
      ]);
    } catch (error) {
      context.logger.warn("cannot tell that the ticket waits", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      });
    }
  }

  /** The ticket's signed evidence package, as a comment on its change request. Only once: it is not tried again. */
  async #postEvidence(project: Project, context: CommandContext): Promise<void> {
    const { pool, mirror, evidence, publicUrl } = this.#options;
    try {
      const found = await readEvidence(
        { pool, mirror, version: evidence?.version ?? "dev" },
        project,
        context.ticketId,
      );
      if (found?.change == null) return;
      const signed = evidence?.signer?.sign(found) ?? { ...found, signature: null };
      const url = publicUrl && new URL(`/tickets/${context.ticketId}`, publicUrl).href;
      await project.scm.comment(
        project.repo,
        found.change.id,
        evidenceComment(signed, url || undefined),
      );
    } catch (error) {
      context.logger.warn("cannot post the evidence package to the change request", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      });
    }
  }

  /**
   * Shows the result of a command at the commit that started it, so that a
   * pull request can wait for it. Must not keep the ticket from going on.
   */
  async #reportCheck(
    context: CommandContext,
    ref: RunRef,
    report: Pick<CheckReport, "state" | "description">,
  ): Promise<void> {
    try {
      const ticket = await this.#ticket(context.ticketId);
      if (ticket.cause?.sha === undefined) return;
      const { sha } = ticket.cause;
      const project = await this.#options.projects.get(context.projectId);
      if (this.#stage(project, ticket, ref.stage).kind !== "command") return;
      const { publicUrl } = this.#options;
      await project.scm.reportCheck(project.repo, sha, {
        name: `nightmill/${ref.stage}`,
        ...report,
        ...(publicUrl && { url: new URL(`/tickets/${context.ticketId}`, publicUrl).href }),
      });
    } catch (error) {
      context.logger.warn("cannot report the result of a command at its commit", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      });
    }
  }

  async #cancelRun(command: RunRef, context: CommandContext): Promise<void> {
    const run = await this.#findRun(context.ticketId, command);
    if (run === undefined) return;
    if (run.status === "queued") {
      // Its image may be in the works; without this it would start afterwards.
      await this.#options.pool.query(
        "update runs set status = 'cancelled' where id = $1 and status = 'queued'",
        [run.id],
      );
      const build = await this.#options.runner.attach?.(`image-${run.id}`).catch(() => undefined);
      await build?.cancel();
      return;
    }
    if (run.status !== "running") return;
    // Waiting for another system's answer: an answer after this is refused.
    const waiting = await this.#options.pool.query(
      `update runs set status = 'cancelled', finished_at = now()
       where id = $1 and status = 'running' and external is not null`,
      [run.id],
    );
    if ((waiting.rowCount ?? 0) > 0) return;
    const handle = await this.#options.runner.attach?.(run.id).catch(() => undefined);
    if (handle === undefined) {
      context.logger.warn("cannot cancel the run: the runner does not know it", { runId: run.id });
      return;
    }
    await handle.cancel();
  }

  async #summary(ticketId: string, ref: RunRef): Promise<string> {
    const { rows } = await this.#options.pool.query<{ summary: string | null }>(
      `select payload->'event'->>'summary' as summary from ticket_events
       where ticket_id = $1 and type = 'run.succeeded' and stage = $2
         and (payload->'event'->>'attempt')::int = $3
       order by id desc limit 1`,
      [ticketId, ref.stage, ref.attempt],
    );
    return rows[0]?.summary ?? "";
  }

  /**
   * The project's other repositories for a run, fetched, each with its tag and
   * the commit it is at: the head of their default branch, or of the ticket's
   * `branch` there for those it may change, to change it (`write`) or to look
   * at what the ticket's work changed from `base` (`look`).
   */
  /** The project's repositories hidden from agents, at the heads of their default branches. */
  async #hidden(
    project: Project,
  ): Promise<{ name: string; repo: RepoRef; tag: string; sha: string }[]> {
    const { mirror } = this.#options;
    return Promise.all(
      (project.hidden ?? []).map(async ({ name, repo, scm }) => {
        await mirror.sync(repo, await scm.remote(repo));
        const head = await mirror.head(repo, await scm.defaultBranch(repo));
        if (head === undefined) {
          throw new Error(
            `the hidden repository ${name} (${repo.host}/${repo.path}) has no default branch`,
          );
        }
        return { name, repo, tag: relatedTag(name), sha: head };
      }),
    );
  }

  async #related(
    project: Project,
    branch: string,
    mode: "read" | "write" | "look",
  ): Promise<
    { name: string; repo: RepoRef; tag: string; sha: string; write?: true; base?: string }[]
  > {
    const { mirror } = this.#options;
    return Promise.all(
      (project.related ?? []).map(async ({ name, repo, scm, write }) => {
        await mirror.sync(repo, await scm.remote(repo));
        const main = await scm.defaultBranch(repo);
        const head = await mirror.head(repo, main);
        if (head === undefined) {
          throw new Error(
            `the repository ${name} (${repo.host}/${repo.path}) has no branch ${main}`,
          );
        }
        const tag = relatedTag(name);
        const work = write && mode !== "read" ? await mirror.head(repo, branch) : undefined;
        if (mode === "write" && write) {
          return { name, repo, tag, sha: work ?? head, write: true as const };
        }
        if (work === undefined || work === head) return { name, repo, tag, sha: head };
        const base = await mirror.mergeBase(repo, head, work);
        return base === work
          ? { name, repo, tag, sha: head }
          : { name, repo, tag, sha: work, base };
      }),
    );
  }

  /**
   * Keeps the videos and pictures a command recorded, if its stage records
   * any, from the run's result: for the review page, also when it failed.
   */
  async #keepRecordings(
    context: CommandContext,
    project: Project,
    ticket: TicketRow,
    ref: RunRef,
    runId: string,
    base: string,
    end: Extract<RunnerEvent, { type: "end" }>,
  ): Promise<void> {
    const stage = this.#stage(project, ticket, ref.stage);
    const folders = stage.kind === "command" ? (stage.recordings ?? []) : [];
    if (folders.length === 0 || end.resultBundle === undefined) return;
    try {
      await this.recordings.keep({
        repo: project.repo,
        runId,
        ticketId: context.ticketId,
        stage: ref.stage,
        bundle: await this.#options.bundles.read(end.resultBundle),
        branch: this.#branch(ticket),
        base,
        folders,
      });
    } catch (error) {
      context.logger.warn("cannot keep what the run recorded", {
        runId,
        reason: errorMessage(error),
      });
    }
  }

  /**
   * Whether the pull request a task works on was merged or closed meanwhile.
   * Then the ticket ends with it, instead of pushing to a branch that may be gone.
   */
  async #changeIsOver(
    project: Project,
    ticket: TicketRow,
    context: CommandContext,
  ): Promise<boolean> {
    const change = ticket.cause?.change;
    if (change === undefined) return false;
    const { state } = await project.scm.getChangeRequest(project.repo, change.id);
    if (state === "open") return false;
    await context.submit(
      { type: state === "merged" ? "change.merged" : "change.closed" },
      { type: "system", id: "scm" },
    );
    return true;
  }

  async #publish(command: RunRef, context: CommandContext): Promise<void> {
    const ref: RunRef = { stage: command.stage, attempt: command.attempt };
    const [ticket, project] = await Promise.all([
      this.#ticket(context.ticketId),
      this.#options.projects.get(context.projectId),
    ]);
    const run = await this.#findRun(context.ticketId, ref);
    if (run?.resultCommit == null) throw new Error("the run has no result to publish");
    if (ticket.replay !== null) {
      // It stays here, for the review and for whoever compares.
      const from = ticket.replay.start;
      const rated = await this.#assess(context, project, ticket, from, run.resultCommit);
      await context.submit({ type: "change.published", ...ref, ...rated }, SYSTEM);
      return;
    }
    if (await this.#changeIsOver(project, ticket, context)) return;
    const { mirror } = this.#options;
    const { repo, scm } = project;
    const branch = this.#branch(ticket);
    const remote = await scm.remote(repo);
    await mirror.sync(repo, remote);
    const remoteHead = await mirror.head(repo, branch);
    // Pushed already by an earlier try of this job: do not push again.
    if (remoteHead !== run.resultCommit) {
      try {
        await mirror.push(repo, remote, { sha: run.resultCommit, branch });
      } catch (error) {
        await context.submit(
          { type: "change.publish_failed", ...ref, reason: errorMessage(error) },
          SYSTEM,
        );
        return;
      }
    }
    const delivered = deliveredPaths(
      this.#stage(project, ticket, ref.stage),
      branchSegment(ticket.externalId),
    );
    const summary = [
      await this.#summary(context.ticketId, ref),
      ...(delivered.length === 0
        ? []
        : [
            "",
            `**Stage \`${ref.stage}\` delivers ${delivered.map((path) => `\`${path}\``).join(", ")}.** Review ${delivered.length === 1 ? "it" : "them"} in the files of this pull request; the next stages build on ${delivered.length === 1 ? "it" : "them"}.`,
          ]),
    ].join("\n");
    const given = ticket.cause?.change;
    const main = await scm.defaultBranch(repo);
    let change = given
      ? await scm.getChangeRequest(repo, given.id)
      : await scm.findChangeRequest(repo, branch);
    const target = change?.base ?? main;
    const from = await mirror
      .head(repo, target)
      .then((head) => head && mirror.mergeBase(repo, head, run.resultCommit as string))
      .catch(() => undefined);
    const rated = await this.#withElsewhere(
      project,
      run.id,
      branch,
      await this.#assess(context, project, ticket, from, run.resultCommit),
    );
    const breaches = await this.#breaches(project, from, run.resultCommit, run.id, branch);
    // If an agent rates it, that comes as a comment of its own.
    const isFinal = project.config.risk?.assess === undefined;
    const note = rated === undefined || !isFinal ? [] : ["", riskNote(rated.risk)];
    if (change === undefined) {
      change = await scm.openChangeRequest(repo, {
        head: branch,
        base: main,
        title: ticket.merges === 0 ? ticket.title : `${ticket.title} (follow-up)`,
        body: this.#body(
          ticket,
          [summary, ...note].join("\n"),
          ticket.task === null && this.#mergesLast(project, ticket)
            ? project.tracker.closes?.(ticket.externalId)
            : undefined,
        ),
      });
    } else {
      await scm.comment(
        repo,
        change.id,
        [
          `nightmill worked on this in run ${command.attempt} of \`${command.stage}\`.`,
          "",
          summary,
          ...note,
        ]
          .join("\n")
          .trim(),
      );
    }
    await mirror.dropResult(repo, run.id).catch(() => {});
    let related: RelatedChange[];
    try {
      related = await this.#publishElsewhere(project, ticket, run.id, branch, change, summary);
    } catch (error) {
      await context.submit(
        { type: "change.publish_failed", ...ref, reason: errorMessage(error) },
        SYSTEM,
      );
      return;
    }
    const published: PublishedChange = {
      id: change.id,
      url: change.url,
      sha: run.resultCommit,
      branch,
      ...(from !== undefined && { base: from }),
      ...(related.length > 0 && { related }),
    };
    await context.submit(
      {
        type: "change.published",
        ...ref,
        change: published,
        ...rated,
        ...(given && { theirs: true as const }),
        ...(breaches.length > 0 && { breaches }),
      },
      SYSTEM,
    );
  }

  /**
   * Adds what the run's work on the project's other repositories changes to
   * the risk and size of the change: each rated on its own by the same rules,
   * its reasons named with the repository. The pull requests are merged
   * together, so they are approved together.
   */
  async #withElsewhere(
    project: Project,
    runId: string,
    branch: string,
    rated: Rated | undefined,
  ): Promise<Rated | undefined> {
    if (rated === undefined) return undefined;
    const { mirror } = this.#options;
    let { risk, size } = rated;
    let elsewhere = false;
    for (const { name, repo, scm, write } of project.related ?? []) {
      if (!write) continue;
      const sha = (await mirror.result(repo, runId)) ?? (await mirror.head(repo, branch));
      if (sha === undefined) continue;
      const main = await mirror.head(repo, await scm.defaultBranch(repo));
      if (main === undefined) continue;
      const files = await mirror.changedFiles(repo, await mirror.mergeBase(repo, main, sha), sha);
      ({ risk, size } = riskElsewhere({ risk, size }, name, files, project.config));
      if (files.length > 0) elsewhere = true;
    }
    // Conditions on paths look at the project's repository: with changes elsewhere, they are not known.
    if (elsewhere) {
      const { paths: _, ...rest } = rated;
      return { ...rest, risk, size, manyPaths: true };
    }
    return { ...rated, risk, size };
  }

  /**
   * Someone merged or closed the ticket's pull request by hand: its pull
   * requests in the other repositories follow. One that cannot be merged
   * gets a comment, for a human; nightmill closes none, it says so.
   */
  async #followRelated(
    project: Project,
    change: PublishedChange,
    state: "merged" | "closed",
  ): Promise<void> {
    for (const { scm, repo, change: other } of relatedTargets(project, change)) {
      try {
        const found = await scm.getChangeRequest(repo, other.id);
        if (found.state !== "open") continue;
        if (state === "closed") {
          await scm.comment(
            repo,
            other.id,
            `${change.url} was closed without merging, so nightmill does not merge this one. Close it too, or take it on.`,
          );
          continue;
        }
        const result = await scm.mergeChangeRequest(repo, other.id, {
          sha: found.headSha,
          method: project.config.risk?.mergeMethod ?? "merge",
        });
        if (!result.merged) {
          const why = `nightmill could not merge this together with ${change.url}: ${result.reason}. Merge it by hand.`;
          await scm.comment(repo, other.id, why);
          await project.scm.comment(project.repo, change.id, `\`${other.name}\`: ${why}`);
        }
      } catch {
        // The ticket ends with its own pull request; the others are told when they can be.
      }
    }
  }

  /**
   * Pushes a run's work on the project's other repositories to the ticket's
   * branch there, each with a pull request that goes together with `change`.
   * Returns the pull requests the ticket has there, including those of
   * earlier runs.
   */
  async #publishElsewhere(
    project: Project,
    ticket: TicketRow,
    runId: string,
    branch: string,
    change: { id: string; url: string },
    summary: string,
  ): Promise<RelatedChange[]> {
    const { mirror } = this.#options;
    const related: RelatedChange[] = [];
    const opened: string[] = [];
    for (const { name, repo, scm, write } of project.related ?? []) {
      if (!write) continue;
      const sha = await mirror.result(repo, runId);
      const where = `${repo.host}/${repo.path}`;
      if (sha !== undefined) {
        const remote = await scm.remote(repo);
        await mirror.sync(repo, remote);
        if ((await mirror.head(repo, branch)) !== sha) {
          try {
            await mirror.push(repo, remote, { sha, branch });
          } catch (error) {
            throw new Error(`pushing to ${name} (${where}) failed: ${errorMessage(error)}`);
          }
        }
      }
      let other = await scm.findChangeRequest(repo, branch);
      if (other === undefined && sha !== undefined) {
        other = await scm.openChangeRequest(repo, {
          head: branch,
          base: await scm.defaultBranch(repo),
          title: ticket.title,
          body: [
            `Goes together with ${change.url}: nightmill merges them together. Review it there, or here.`,
            "",
            summary,
          ].join("\n"),
        });
        opened.push(`- \`${name}\`: ${other.url}`);
      } else if (other !== undefined && sha !== undefined) {
        await scm.comment(repo, other.id, `nightmill worked on this again, for ${change.url}.`);
      }
      if (sha !== undefined) await mirror.dropResult(repo, runId).catch(() => {});
      if (other !== undefined) {
        related.push({ name, id: other.id, url: other.url, sha: sha ?? other.headSha });
      }
    }
    if (opened.length > 0) {
      await project.scm.comment(
        project.repo,
        change.id,
        [
          "This pull request goes together with pull requests in the project's other repositories. nightmill merges them together, the others first:",
          "",
          ...opened,
        ].join("\n"),
      );
    }
    return related;
  }

  /**
   * What the change brings into the architecture model that the project's
   * rules forbid; what the model had before does not count.
   */
  async #breaches(
    project: Project,
    from: string | undefined,
    sha: string,
    runId: string,
    branch: string,
  ): Promise<RuleBreach[]> {
    const { repo, config } = project;
    const rules = config.architecture?.rules ?? [];
    if (rules.length === 0 || from === undefined) return [];
    const { mirror } = this.#options;
    const named = (name: string | undefined, files: readonly ChangedFile[]) =>
      files.flatMap(({ path, from: was }) =>
        [path, ...(was === undefined ? [] : [was])].map((each) =>
          name === undefined ? each : `${name}:${each}`,
        ),
      );
    const paths = named(undefined, await mirror.changedFiles(repo, from, sha));
    // The model is also that of the other repositories, with the run's work where it changed them.
    const others: ModelElsewhere[] = [];
    for (const { name, repo: theirs, scm, write } of project.related ?? []) {
      // One that cannot be read now is left out of the model, rather than stopping the publication.
      const head = await scm
        .defaultBranch(theirs)
        .then((main) => mirror.head(theirs, main))
        .catch(() => undefined);
      if (head === undefined) continue;
      const work = write
        ? ((await mirror.result(theirs, runId)) ?? (await mirror.head(theirs, branch)))
        : undefined;
      if (work === undefined || work === head) {
        others.push({ name, repo: theirs, base: head, sha: head });
        continue;
      }
      const base = await mirror.mergeBase(theirs, head, work);
      others.push({ name, repo: theirs, base, sha: work });
      paths.push(...named(name, await mirror.changedFiles(theirs, base, work)));
    }
    const delta = await architectureDelta(mirror, repo, from, sha, paths, rules, others);
    return (delta?.breaches ?? [])
      .filter((breach) => !breach.before)
      .map(({ before: _, ...breach }) => breach);
  }

  /**
   * Risk and size of the whole pull request, not only of the last run; `from`
   * is where it started. Undefined if they cannot be told.
   */
  async #assess(
    context: CommandContext,
    { repo, config }: Project,
    { labels }: TicketRow,
    from: string | undefined,
    sha: string,
  ): Promise<Rated | undefined> {
    try {
      if (from === undefined) throw new Error("it is not known where the branch started");
      const files = await this.#options.mirror.changedFiles(repo, from, sha);
      const sum = (of: "added" | "deleted") => files.reduce((all, file) => all + file[of], 0);
      const size = { files: files.length, added: sum("added"), deleted: sum("deleted") };
      // For stages' conditions, with the ticket's labels now.
      const changed =
        files.length > MAX_PATHS
          ? { manyPaths: true as const }
          : { paths: files.map(({ path }) => path) };
      return {
        risk: assessRisk(files, riskRules(config), labels),
        size,
        ...changed,
        labels: labels.slice(0, 50),
      };
    } catch (error) {
      context.logger.warn("cannot tell the risk of a change", {
        ticketId: context.ticketId,
        reason: errorMessage(error),
      });
      return undefined;
    }
  }

  async #rulesRisk(
    { repo, config }: Project,
    { labels }: TicketRow,
    sha: string,
    target: string,
    related: readonly { name: string; repo: RepoRef; sha: string; base?: string }[],
  ): Promise<Risk> {
    const { mirror } = this.#options;
    const from = await mirror.mergeBase(repo, target, sha);
    const files = await mirror.changedFiles(repo, from, sha);
    let rated = {
      risk: assessRisk(files, riskRules(config), labels),
      size: { files: 0, added: 0, deleted: 0 },
    };
    for (const other of related) {
      if (other.base === undefined) continue;
      const theirs = await mirror.changedFiles(other.repo, other.base, other.sha);
      rated = riskElsewhere(rated, other.name, theirs, config);
    }
    return rated.risk;
  }

  #body(ticket: TicketRow, summary: string, closes?: string): string {
    const kind = ticket.task === null ? "Ticket" : "Task";
    const link = ticket.url ? `[${ticket.externalId}](${ticket.url})` : `\`${ticket.externalId}\``;
    return [
      `${kind}: ${link}`,
      ...(closes === undefined ? [] : ["", closes]),
      "",
      summary.trim() === "" ? "_The agent left no summary._" : summary.trim(),
      "",
      "---",
      "Made by [nightmill](https://github.com/JeremiasEh/nightmill). Request changes in a review and it reworks this pull request; approve or merge it to accept.",
    ].join("\n");
  }

  /**
   * The periodic work: imports new tickets from each project's tracker, reads
   * the change requests of tickets that wait at a review gate, goes on with
   * tickets that were waiting for the budget, and starts tasks that are due.
   */
  async poll(store: TicketStore): Promise<void> {
    await this.#lookExternal(store).catch((error: unknown) =>
      this.#options.logger.warn("cannot look at external stages", { reason: errorMessage(error) }),
    );
    await this.#overdueExternal(store).catch((error: unknown) =>
      this.#options.logger.warn("cannot look for answers that did not come", {
        reason: errorMessage(error),
      }),
    );
    const now = Date.now();
    const projects = await this.#options.projects.list();
    const { paused, careful } = await this.#pauses.read(
      projects.flatMap((project) => [scmHost(project), trackerOf(project)]),
    );
    for (const project of projects) {
      const hosts = [scmHost(project), trackerOf(project)];
      // A host that asked to wait is left alone, and asked less often for a while after.
      if (hosts.some((host) => paused.has(host))) continue;
      const marks = await this.#marks.read([hookedKey(project), `looked:${project.id}`]);
      const looked = now - (marks.get(`looked:${project.id}`) ?? 0);
      if (hosts.some((host) => careful.has(host)) && looked < CAREFUL_LOOK_MS) continue;
      // While its host's webhooks arrive, they say when to look; now and then all the same.
      const hooked = now - (marks.get(hookedKey(project)) ?? 0) < HOOKED_POLL_MS;
      await this.#look(store, project, { all: !(hooked && looked < HOOKED_POLL_MS) });
    }
    await this.#scanReverts(projects, now);
    await this.#alertUnusual(projects).catch((error) =>
      this.#options.logger.warn("cannot tell about unusual costs", {
        reason: errorMessage(error),
      }),
    );
    await this.#alertBudgets(projects).catch((error) =>
      this.#options.logger.error("checking the budgets failed", { reason: errorMessage(error) }),
    );
  }

  /**
   * Tells the channels for `budget` when a budget's spending reaches one of
   * its alerts: once in each day or month, with the highest one reached.
   */
  /** Records reverts of merged changes, as change failures; each project every quarter of an hour. */
  async #scanReverts(projects: readonly Project[], now: number): Promise<void> {
    const { pool, mirror, logger } = this.#options;
    for (const project of projects) {
      if (!(await this.#marks.claim(`scanned:${project.id}`, REVERT_SCAN_MS, now))) continue;
      try {
        for (const revert of await scanReverts(pool, mirror, project)) {
          logger.info("a merged change was reverted", {
            project: project.slug,
            ticket: revert.ticketId,
            commit: revert.commit,
          });
        }
      } catch (error) {
        logger.warn("cannot look for reverts", {
          project: project.slug,
          reason: errorMessage(error),
        });
      }
      await this.#reviewAutonomy(project).catch((error) =>
        logger.error("cannot review the project's autonomy", {
          project: project.slug,
          reason: errorMessage(error),
        }),
      );
    }
  }

  /**
   * Tightens the project's autonomy when too many of its recent merged changes
   * failed or came back; says so in the audit log and to the channels. It takes
   * effect when the project is read next, within a minute.
   */
  async #reviewAutonomy(project: Project): Promise<void> {
    const { pool, logger, notifier, publicUrl } = this.#options;
    const rules = project.autonomyRules;
    if (rules === undefined || project.tightened !== undefined) return;
    if (!hasAutonomy(project.config.risk)) return;
    const state = await readAutonomyState(pool, project.id);
    if (state.tightened !== null) return;
    const record = await readRecord(pool, project.id, rules.window, state.restoredAt);
    const reason = tightenReason(record, rules);
    if (reason === undefined || !(await tightenAutonomy(pool, project, reason))) return;
    await audit(pool, NIGHTMILL, {
      action: "project.autonomy_tightened",
      subject: project.slug,
      details: { reason, ...record },
    });
    logger.warn("autonomy tightened", { project: project.slug, reason });
    await notifier
      ?.sendAutonomy({
        project: project.slug,
        text: `nightmill no longer merges by itself, and approves less by itself, because ${reason}. An administrator restores it on the Projects page.`,
        link: publicUrl ? new URL("/projects", publicUrl).href : null,
      })
      .catch(() => undefined);
  }

  /**
   * Tells the channels for `budget` once about each ticket, and each
   * project's day, that cost its `unusual` factor or more of the usual.
   */
  async #alertUnusual(projects: readonly Project[]): Promise<void> {
    const { notifier, pool, publicUrl } = this.#options;
    if (notifier === undefined || !notifier.any) return;
    const link = (route: string) => (publicUrl ? new URL(route, publicUrl).href : null);
    for (const project of projects) {
      const factor = project.costRules?.unusual ?? null;
      if (factor === null) continue;
      // Each once: a ticket ever, a project's day once that day.
      const once = async (scope: string, start: string) =>
        (
          await pool.query(
            `insert into budget_alerts (scope, period, period_start, percent)
             values ($1, 'day', ${start}, 0) on conflict do nothing returning scope`,
            [scope],
          )
        ).rows.length > 0;
      for (const ticket of await unusualTickets(pool, project.id, factor)) {
        if (!(await once(`unusual ticket ${ticket.id}`, "'epoch'::timestamptz"))) continue;
        await notifier.sendUnusual({
          project: project.slug,
          ticket: { id: ticket.id, externalId: ticket.externalId, title: ticket.title },
          costUsd: ticket.costMicroUsd / 1_000_000,
          usualUsd: ticket.usualMicroUsd / 1_000_000,
          link: link(`/tickets/${ticket.id}`),
        });
      }
      const day = await unusualDay(pool, project.id, factor);
      if (day === undefined) continue;
      if (!(await once(`unusual day ${project.slug}`, periodStart("day")))) continue;
      await notifier.sendUnusual({
        project: project.slug,
        ticket: null,
        costUsd: day.costMicroUsd / 1_000_000,
        usualUsd: day.usualMicroUsd / 1_000_000,
        link: link("/costs"),
      });
    }
  }

  async #alertBudgets(projects: readonly Project[]): Promise<void> {
    const { notifier, pool, publicUrl } = this.#options;
    if (notifier === undefined || !notifier.any) return;
    const budgets = new Map<string, SharedBudget>();
    for (const project of projects) {
      if (project.budget !== undefined) {
        budgets.set(project.slug, {
          scope: project.slug,
          budget: project.budget,
          projects: [project.slug],
        });
      }
      for (const shared of project.sharedBudgets ?? []) budgets.set(shared.scope, shared);
    }
    for (const { scope, budget, projects: slugs } of budgets.values()) {
      const spent = await spentBy(pool, slugs);
      for (const { period, limitMicroUsd, spentMicroUsd } of budgetStatus(budget, spent)) {
        const reached = (budget.alerts ?? [80, 100]).filter(
          (percent) => spentMicroUsd * 100 >= limitMicroUsd * percent,
        );
        if (reached.length === 0) continue;
        const { rows } = await pool.query<{ percent: number }>(
          `insert into budget_alerts (scope, period, period_start, percent)
           select $1, $2, ${periodStart(period)}, unnest($3::int[])
           on conflict do nothing returning percent`,
          [scope, period, reached],
        );
        if (rows.length === 0) continue;
        await notifier.sendBudget({
          scope,
          projects: slugs,
          period,
          percent: Math.max(...rows.map(({ percent }) => percent)),
          spentUsd: spentMicroUsd / 1_000_000,
          limitUsd: limitMicroUsd / 1_000_000,
          link: publicUrl ? new URL("/costs", publicUrl).href : null,
        });
      }
    }
  }

  /** Looks at one project at once, as after a webhook said something changed there. */
  async pollProject(store: TicketStore, projectId: string): Promise<void> {
    const project = (await this.#options.projects.list()).find(({ id }) => id === projectId);
    if (project !== undefined) await this.#look(store, project, { all: true });
  }

  /** A webhook of this host (its name in the settings) was genuine: it tells about changes from now on. */
  async hookReceived(name: string): Promise<void> {
    await this.#marks.set(`hooked:${name}`);
  }

  /**
   * Without `all`, only what no webhook tells about: tasks that are due, and
   * tickets waiting for the budget; tickets too, unless they are the SCM
   * host's issues, whose changes come with the same webhooks.
   */
  async #look(store: TicketStore, project: Project, { all }: { all: boolean }): Promise<void> {
    if (all) await this.#marks.set(`looked:${project.id}`);
    const scm = scmHost(project);
    // A host that asks to wait gets no more requests in this round.
    if (all || project.trackerHooked !== true) {
      if (
        !(await this.#attempt(
          project,
          () => this.#importTickets(store, project),
          undefined,
          trackerOf(project),
          (problem) => this.#trackerProblem(project, problem),
        ))
      )
        return;
    }
    if (
      all &&
      !(await this.#attempt(project, () => this.#readReviews(store, project), undefined, scm))
    )
      return;
    await this.#attempt(project, () => this.#resumeHeld(store, project));
    if (!(await this.#attempt(project, () => this.#watcher.look(store, project), undefined, scm)))
      return;
    if (all) await this.#attempt(project, () => this.#reportEvals(project), undefined, scm);
  }

  /**
   * A problem with one part of the periodic work must not keep the others
   * from being done. False when `host` asked nightmill to wait: then every
   * server leaves it alone until it said.
   */
  async #attempt(
    project: Project,
    work: () => Promise<void>,
    ticketId?: string,
    host?: string,
    /** Told the problem, or `undefined` once the work went well. */
    report?: (problem: string | undefined) => Promise<void>,
  ): Promise<boolean> {
    try {
      await work();
      await report?.(undefined);
      return true;
    } catch (error) {
      // Within a part, such as one ticket's review: the part as a whole stops.
      if (isRateLimited(error) && host === undefined) throw error;
      if (isRateLimited(error) && host !== undefined) {
        await this.#pauses.pause(host, error.until).catch(() => undefined);
        this.#options.logger.warn("a host asks nightmill to wait", {
          projectId: project.id,
          host,
          until: error.until.toISOString(),
        });
        return false;
      }
      this.#options.logger.error("polling a project failed", {
        projectId: project.id,
        project: project.slug,
        ...(host === undefined ? {} : { host }),
        ...(ticketId === undefined ? {} : { ticketId }),
        reason: errorMessage(error),
      });
      await report?.(errorMessage(error));
      return true;
    }
  }

  /** Keeps why its tickets cannot be read, for the web interface; never stops the poll. */
  async #trackerProblem(project: Project, problem: string | undefined): Promise<void> {
    const { pool } = this.#options;
    const query =
      problem === undefined
        ? pool.query("delete from project_problems where project_id = $1", [project.id])
        : pool.query(
            `insert into project_problems (project_id, reason) values ($1, $2)
             on conflict (project_id) do update set reason = excluded.reason, last_at = now()`,
            [project.id, `${trackerTitle(project.trackerName)}: ${problem.slice(0, 500)}`],
          );
    await query.catch((error) =>
      this.#options.logger.warn("cannot keep the project's problem", {
        project: project.slug,
        reason: errorMessage(error),
      }),
    );
  }

  async #importTickets(store: TicketStore, project: Project): Promise<void> {
    for (const ticket of await project.tracker.listTickets()) {
      await store.importTicket({
        orgId: project.orgId,
        projectId: project.id,
        tracker: project.trackerName,
        ticket,
      });
    }
  }

  /** Shows what a changed prompt does in the pull request that changes it, once all is done. */
  async #reportEvals(project: Project): Promise<void> {
    const { pool, publicUrl } = this.#options;
    const { rows } = await pool.query<{ id: string; branch: string }>(
      `select replay->>'eval' as id, min(replay->>'promptRef') as branch from tickets
       where project_id = $1 and replay ? 'promptRef' and not replay ? 'reported'
       group by 1 having bool_and(status in ('done', 'cancelled'))`,
      [project.id],
    );
    for (const { id, branch } of rows) {
      const change = await project.scm.findChangeRequest(project.repo, branch);
      const [result] = await readEvals(pool, { orgIds: [project.orgId], id });
      if (change !== undefined && result !== undefined) {
        await project.scm.comment(project.repo, change.id, evalReport(result, publicUrl));
      }
      await pool.query(
        `update tickets set replay = replay || '{"reported": true}' where replay->>'eval' = $1`,
        [id],
      );
    }
  }

  async #resumeHeld(store: TicketStore, project: Project): Promise<void> {
    const { pool } = this.#options;
    const { rows } = await pool.query<{ id: string }>(
      `select t.id from tickets t
       where t.project_id = $1 and t.status = 'waiting'
         and (select e.payload->'state'->>'held' from ticket_events e
              where e.ticket_id = t.id and e.payload ? 'state' order by e.id desc limit 1) = 'true'
       order by t.created_at`,
      [project.id],
    );
    if (rows.length === 0) return;
    if ((await this.#stopFor(project)) !== undefined) return;
    if ((await this.#budgetUsedUp(project)) !== undefined) return;
    // Only as many as its limits of runs at once leave room for; the oldest first.
    let room = rows.length;
    for (const limit of project.runLimits ?? []) {
      room = Math.min(room, limit.max - (await this.#activeRuns(limit.projects)));
    }
    for (const { id } of rows.slice(0, Math.max(0, room))) {
      await store.submit(id, { type: "ticket.retried" }, SYSTEM);
    }
  }

  async #readReviews(store: TicketStore, project: Project): Promise<void> {
    for (const row of await this.#reviewable(project)) {
      await this.#attempt(project, () => this.#readReview(store, project, row), row.ticketId);
    }
  }

  async #reviewable(project: Project): Promise<Reviewable[]> {
    // Tickets at a gate or to be merged, with the change their stage published last. And blocked ones
    // that work on someone's pull request: they end with it.
    const { rows } = await this.#options.pool.query<Reviewable>(
      `select t.id as "ticketId", t.current_stage as stage, t.task, t.replay, t.flow,
         s.phase, s.risk, s.environment, s.since,
         t.cause->'change'->>'id' as given,
         (select e.payload->'event'->'change' from ticket_events e
          where e.ticket_id = t.id and e.type = 'change.published' and e.stage = t.current_stage
          order by e.id desc limit 1) as change,
         (select e.payload->'event'->'change' from ticket_events e
          where e.ticket_id = t.id and e.type = 'change.published' and e.payload->'event' ? 'change'
          order by e.id desc limit 1) as latest
       from tickets t
       cross join lateral (
         select e.payload->'state'->>'phase' as phase, e.payload->'state'->'risk' as risk,
           e.payload->'state'->>'environment' as environment, e.created_at as since
         from ticket_events e
         where e.ticket_id = t.id and e.payload ? 'state' and not e.payload ? 'ignored'
         order by e.id desc limit 1) s
       where t.project_id = $1 and t.status in ('waiting', 'running')
         and (s.phase in ('gate', 'merging', 'merge') or (s.phase = 'blocked' and t.cause ? 'change'))`,
      [project.id],
    );
    return rows;
  }

  async #readReview(store: TicketStore, project: Project, row: Reviewable): Promise<void> {
    const id = (row.change ?? row.latest)?.id ?? row.given;
    if (id === null) return;
    const change = await project.scm.getChangeRequest(project.repo, id);
    if (change.state === "merged" || change.state === "closed") {
      const known = row.change ?? row.latest;
      if (known !== null) await this.#followRelated(project, known, change.state);
      await store.submit(
        row.ticketId,
        { type: change.state === "merged" ? "change.merged" : "change.closed" },
        { type: "system", id: "scm" },
      );
      return;
    }
    // A gate is decided on what its own stage published; merging takes the pull request as it is.
    const waitsToMerge = row.phase === "merging" || row.phase === "merge";
    const published = waitsToMerge ? (row.change ?? row.latest) : row.change;
    if (row.phase === "blocked" || published === null) return;
    const config = ticketPipeline(project.config, row);
    const stage = config.stages.find((candidate) => candidate.name === row.stage);
    const gate =
      stage === undefined
        ? undefined
        : "gate" in stage
          ? stage.gate
          : stage.kind === "deploy"
            ? stage.environments.find(({ name }) => name === row.environment)?.gate
            : undefined;
    const approvers = resolveApprovers(
      gate === undefined ? [] : gatePrincipals(config, gate, row.risk ?? undefined),
      project.approvers,
    );
    const reviews = await project.scm.listReviews(project.repo, change.id);
    const decided = decideFromReviews(reviews, {
      commit: published.sha,
      ...(approvers ? { approvers } : {}),
    });
    // Changes asked for in its pull requests in the other repositories send the work back too.
    const decision =
      decided?.decision === "rejected"
        ? decided
        : ((await this.#rejectedElsewhere(project, published, approvers)) ?? decided);
    if (row.phase === "merging" && decision?.decision !== "rejected") {
      await this.#merge(store, project, row, published);
      return;
    }
    // Besides reviews, what the project lets send the work back while it waits.
    const follow = config.pullRequest;
    const waits = row.phase === "gate" || row.phase === "merge";
    // A review that decides comes first; waiting to be merged, approvals count no more.
    const undecided =
      decision === undefined || (row.phase === "merge" && decision.decision !== "rejected");
    if (undecided && follow && waits && stage?.kind === "agent") {
      const sent = await this.#sentBack(row.ticketId);
      const since = sent.at !== null && sent.at > row.since ? sent.at : row.since;
      const command = follow.comments
        ? commentCommands(reviews, { since, ...(approvers ? { approvers } : {}) })
        : undefined;
      if (command !== undefined) {
        await store.submit(
          row.ticketId,
          {
            type: "gate.decided",
            stage: row.stage,
            decision: "rejected",
            feedback: command.feedback,
          },
          { type: "user", id: command.by },
        );
        return;
      }
      if (follow.failedChecks && !sent.checks) {
        const checks = await project.scm.checks(project.repo, published.sha);
        if (checks.state === "failed") {
          await store.submit(
            row.ticketId,
            {
              type: "gate.decided",
              stage: row.stage,
              decision: "rejected",
              feedback: checksFeedback(checks.failures),
            },
            CHECKS,
          );
          return;
        }
      }
    }
    // Waiting for a person to merge it: only a request for changes still counts.
    if (decision === undefined || (row.phase === "merge" && decision.decision !== "rejected"))
      return;
    // Four eyes count accounts: a reviewer on the host could be one of them again. (An approval
    // stage publishes nothing of its own, so today this is never reached; it stays so.)
    const fourEyes = stage?.kind === "approval" && (stage.approvals ?? 1) > 1;
    if (fourEyes && decision.decision === "approved") return;
    await store.submit(
      row.ticketId,
      {
        type: "gate.decided",
        stage: row.stage,
        decision: decision.decision,
        feedback: decision.feedback,
        by: decision.by,
      },
      { type: "user", id: decision.by },
    );
  }

  /**
   * What sent the work back since it was last published: when last, and
   * whether failed checks did. Then a person decides: the same failure or
   * comment does not send it back again.
   */
  async #sentBack(ticketId: string): Promise<{ at: Date | null; checks: boolean }> {
    const { rows } = await this.#options.pool.query<{ at: Date | null; checks: boolean }>(
      `select max(e.created_at) as at, coalesce(bool_or(e.actor_id = $2), false) as checks
         from ticket_events e
        where e.ticket_id = $1 and e.type = 'gate.decided' and e.payload->'event'->>'decision' = 'rejected'
          and e.id > coalesce((select max(p.id) from ticket_events p
                               where p.ticket_id = $1 and p.type = 'change.published'), 0)`,
      [ticketId, CHECKS.id],
    );
    return { at: rows[0]?.at ?? null, checks: rows[0]?.checks === true };
  }

  /**
   * The first of the ticket's pull requests in the other repositories where
   * someone who may decide asked for changes to what nightmill published:
   * that decision, its remarks named with the repository.
   */
  async #rejectedElsewhere(
    project: Project,
    published: PublishedChange,
    approvers: string[] | undefined,
  ): Promise<ReviewDecision | undefined> {
    for (const { name, id, sha } of published.related ?? []) {
      const where = project.related?.find((other) => other.name === name);
      if (where === undefined) continue;
      const change = await where.scm.getChangeRequest(where.repo, id);
      if (change.state !== "open") continue;
      const decided = decideFromReviews(await where.scm.listReviews(where.repo, id), {
        commit: sha,
        ...(approvers ? { approvers } : {}),
      });
      if (decided?.decision !== "rejected") continue;
      return {
        ...decided,
        feedback: decided.feedback.map((remark) =>
          remark.path === undefined
            ? { ...remark, body: `On the pull request in \`${name}\`: ${remark.body}` }
            : { ...remark, path: relatedPath(name, remark.path) },
        ),
      };
    }
    return undefined;
  }

  async #merge(
    store: TicketStore,
    project: Project,
    { ticketId, since }: Reviewable,
    change: PublishedChange,
  ): Promise<void> {
    const { repo, scm, config } = project;
    const elapsed = Date.now() - since.getTime();
    const { mirror } = this.#options;
    const conflicts = async (other?: RelatedTarget) => {
      const where = other ?? { repo, scm, change };
      await mirror.sync(where.repo, await where.scm.remote(where.repo));
      const target = await where.scm.defaultBranch(where.repo);
      const head = await mirror.head(where.repo, target);
      if (head === undefined || !(await mirror.conflicts(where.repo, where.change.sha, head)))
        return undefined;
      return { target };
    };
    let result: MergeResult;
    try {
      result = await mergeApproved(
        scm,
        repo,
        change,
        config.risk,
        elapsed,
        conflicts,
        relatedTargets(project, change),
      );
    } catch (error) {
      // Perhaps the host is down for a moment, perhaps a permission is missing.
      if (elapsed < GIVE_UP_MERGING_MS) throw error;
      result = { state: "refused", reason: `not merged: ${errorMessage(error)}` };
    }
    if (result.state === "waiting") return;
    const event: TicketEvent =
      result.state === "conflict"
        ? {
            type: "change.merge_failed",
            reason: result.reason,
            conflict: {
              target: result.target,
              ...(result.repository !== undefined && { repository: result.repository }),
            },
          }
        : result.state === "refused"
          ? { type: "change.merge_failed", reason: result.reason }
          : { type: result.state === "merged" ? "change.merged" : "change.closed" };
    await store.submit(ticketId, event, SYSTEM);
  }
}

/** Where a published change's change requests in the project's other repositories are. */
function relatedTargets(project: Project, change: PublishedChange): RelatedTarget[] {
  return (change.related ?? []).flatMap((other) => {
    const found = project.related?.find(({ name }) => name === other.name);
    return found === undefined ? [] : [{ scm: found.scm, repo: found.repo, change: other }];
  });
}

/**
 * Adds the files of the ticket's work in the other repository `name` to the
 * risk and size of the change: rated by the same rules, on their own paths,
 * and named with the repository.
 */
function riskElsewhere(
  { risk, size }: { risk: Risk; size: ChangeSize },
  name: string,
  files: readonly ChangedFile[],
  config: FactoryConfig,
): { risk: Risk; size: ChangeSize } {
  if (files.length === 0) return { risk, size };
  const theirs = assessRisk([...files], riskRules(config), []);
  const reasons = [
    ...risk.reasons,
    ...theirs.reasons.map((reason) => ({
      ...reason,
      text: `${reason.text} (in \`${name}\`)`,
      paths: reason.paths.map((path) => relatedPath(name, path)),
    })),
  ].sort((a, b) => RISK_LEVELS.indexOf(b.level) - RISK_LEVELS.indexOf(a.level));
  return {
    risk: { ...risk, level: reasons[0]?.level ?? "low", reasons },
    size: {
      files: size.files + files.length,
      added: size.added + files.reduce((sum, file) => sum + file.added, 0),
      deleted: size.deleted + files.reduce((sum, file) => sum + file.deleted, 0),
    },
  };
}

/**
 * The command, and at its end, also when it fails, a commit of what it
 * recorded in `folders`, which nightmill takes from the result: the folders
 * are usually ignored by git. The command's status stays its own.
 */
function keepRecordings(command: string, folders: readonly string[]): string {
  if (folders.length === 0) return command;
  const quoted = folders.map((folder) => `'${folder.replaceAll("'", "'\\''")}'`).join(" ");
  return [
    "set +e",
    "(",
    "set -e",
    command,
    ")",
    "status=$?",
    `for folder in ${quoted}; do [ -d "$folder" ] && git add --force -- "$folder" >/dev/null 2>&1; done`,
    'git -c user.name=nightmill -c user.email=nightmill@localhost commit --quiet --no-verify -m "nightmill: recordings" >/dev/null 2>&1',
    'exit "$status"',
  ].join("\n");
}

/**
 * Checks out the project's other repositories for a command, each at
 * `.git/repos/<name>`: with the ticket's work there, if it changed one.
 * Names are lowercase letters, digits and dashes.
 */
function checkOutRelated(related: readonly { name: string; tag: string }[]): string {
  return related
    .map(
      ({ name, tag }) => `git worktree add --quiet --detach .git/repos/${name} ${tag} >/dev/null\n`,
    )
    .join("");
}

/** The agent of a stage's runs, if an agent does it. */
/**
 * The stage's MCP servers, and those its agent always has; reviews and risk
 * ratings only look at the change, and get none of the agent's.
 */
function mcpOf(
  stage: { agent: string; mcp: readonly string[] },
  project: Project,
  looks: boolean,
): string[] {
  const own = looks ? [] : (project.agentProfiles?.[stage.agent]?.mcp ?? []);
  return [...new Set([...stage.mcp, ...own])];
}

function agentOf(stage: { kind: string; agent?: string }): string | undefined {
  return stage.kind === "agent" ? stage.agent : undefined;
}
