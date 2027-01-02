/**
 * The validated, normalized form of `factory.yaml` that the rest of nightmill
 * works with: stages as an ordered list with an explicit kind, defaults
 * applied, and model aliases resolved to `<provider>/<model>`.
 */

import { matchesGlob } from "node:path/posix";
import type { z } from "zod";
import type { GateKind, GateMode } from "../domain.js";
import { type Condition, holds } from "../flow/condition.js";
import {
  END,
  type FlowEdge,
  type FlowGraph,
  type FlowGroup,
  groupNode,
  START,
} from "../flow/graph.js";
import { type ArchitectureRule, parseRule } from "./architecture-rules.js";
import {
  type BuiltinStage,
  builtinCheckImage,
  CHECK_COMMAND,
  isBuiltinCheck,
} from "./builtin-stages.js";
import { deliversDocuments } from "./documents.js";
import { applyMinimum, type Minimum } from "./minimum.js";
import type { ModelLimits } from "./model-limits.js";
import { atMost, DEFAULT_RISK, type Risk, type RiskLevel, type RiskRules } from "./risk.js";
import { edgeEnds, type FactoryInput, type RiskInput } from "./schema.js";
import type { Trigger } from "./trigger.js";

/** Applies when a stage or environment does not set `gate`: a human looks before anything continues. */
export const DEFAULT_GATE: GateMode = "review";

export interface Gate {
  mode: GateMode;
  /** Who may decide. Empty means: anyone allowed by the project's policies. Always empty for `auto`. */
  approvers: string[];
}

/** What happens when a stage fails: tests fail, a review asks for changes, people reject. */
export interface OnFail {
  /** The agent stage before it that gets the work back; default: the last one. */
  sendBackTo?: string | undefined;
  /** No stage gets it back: a person decides. */
  block?: true | undefined;
  /** How often it may send the work back, within the instance's limits. */
  rounds?: number | undefined;
}

/** Limits of a stage's runs; they can only be stricter than the instance's. */
export interface StageLimits {
  /** Minutes a run may take. */
  timeout?: number | undefined;
}

interface StageBase {
  name: string;
  description?: string;
  /** Whether it runs; otherwise it is skipped. */
  when?: Condition;
  /** Where its failures send the work, and how often. */
  onFail?: OnFail;
  /** The stage of the organization's library it is, as `org://<name>`. */
  from?: string;
  /** Limits of its runs, within the instance's. */
  limits?: StageLimits;
  gate: Gate;
  network: string[];
  /** Plugin settings from `with`, passed through unchanged. */
  settings: Record<string, unknown>;
}

/** An agent does the stage. */
export interface AgentStage extends StageBase {
  kind: "agent";
  agent: string;
  /** Resolved model, `<provider>/<model>`. */
  model: string;
  prompt?: string;
  mcp: string[];
  /** A second agent looks at the published work before the gate. */
  agentReview?: AgentReview;
  /** `false`: a human approves, however low the risk. */
  autoApprove?: false;
  /**
   * The documents it writes instead of code, as paths in the repository in which
   * `<ticket>` stands for the ticket. It may change only these files.
   */
  delivers?: string[];
  /** The agent may ask before it works, if the ticket leaves something open. */
  questions?: true;
  /** It checks the earlier stages' work against the acceptance criteria, and changes nothing. */
  verifies?: true;
  /**
   * It is one of nightmill's built-in stages: it checks the earlier stages'
   * work for one concern, with nightmill's instructions, as one that `verifies`.
   */
  uses?: BuiltinStage;
  /** What its gate decides about, if `factory.yaml` says; only for one that `delivers`. */
  gateKind?: "requirements" | "architecture";
}

/** Folders that hold architecture: the model, or decision records. */
const ARCHITECTURE = /^(architecture\/|(.*\/)?adrs?\/)/;

/**
 * What a stage's gate decides about, for who may decide it. A stage that may
 * change code is always `code`; one that writes only documents is
 * `architecture` when they are in `architecture/` or a folder of decision
 * records (`adr/`), otherwise `requirements`, unless `factory.yaml` names it.
 */
export function gateKindOf(stage: Stage): GateKind {
  switch (stage.kind) {
    case "deploy":
      return "deploy";
    case "tests":
      return "verification";
    case "manual":
    case "approval":
      return stage.gateKind ?? "code";
    case "agent":
      if (stage.verifies) return "verification";
      if (deliversDocuments(stage.delivers)) {
        return (
          stage.gateKind ??
          ((stage.delivers ?? []).some((path) => ARCHITECTURE.test(path))
            ? "architecture"
            : "requirements")
        );
      }
      return "code";
    default:
      return "code";
  }
}

/**
 * The files a stage delivers for a ticket; `ticket` is the ticket's part of the
 * branch name. A path that ends in `/` is a folder, with any file in it.
 */
export function deliveredPaths(stage: Stage, ticket: string): string[] {
  if (stage.kind !== "agent") return [];
  return (stage.delivers ?? []).map((path) => path.replaceAll("<ticket>", ticket));
}

/** Whether a file is one of those delivered, or in one of the folders. */
export function isDelivered(path: string, delivered: readonly string[]): boolean {
  return delivered.some((each) => (each.endsWith("/") ? path.startsWith(each) : path === each));
}

export interface AgentReview {
  agent: string;
  model: string;
  prompt?: string;
  network: string[];
  /** Times it may send the work back; then the gate decides. */
  rounds: number;
}

/** Runs of a stage's agent review go by this name. No stage can have it, because of the dot. */
export const reviewName = (stage: string) => `${stage}.review`;
export const isReviewName = (name: string) => name.endsWith(".review");
/** The same for the runs that rate the risk of a stage's work. */
export const assessName = (stage: string) => `${stage}.risk`;
export const isAssessName = (name: string) => name.endsWith(".risk");

export interface TestStage extends StageBase {
  kind: "tests";
  suites: string[];
  /**
   * What runs them, once `suites` in `factory.yaml` gives each a command; until
   * then a human runs the tests and approves.
   */
  run?: { command: string; network: string[]; recordings?: string[] };
  /** Its suites are protected acceptance tests: no agent gets their output. */
  hidden?: true;
  /** The organization's required checks: added by its minimum gates, not the project. */
  required?: true;
}

/** Deploys to environments in order. The stage's own gate is unused; each environment has one. */
export interface DeployStage extends Omit<StageBase, "gate"> {
  kind: "deploy";
  environments: Environment[];
}

export interface Environment {
  name: string;
  gate: Gate;
  /** Deploys and checks, at the ticket's branch; without it a human deploys. */
  run?: { command: string; network: string[] };
  /** Or the repository's CI/CD deploys, started and followed by nightmill. */
  pipeline?: PipelineStep;
  /** Where a deployed ticket can be looked at; `<ticket>` stands for it. */
  url?: string;
}

/** The address of a ticket deployed to an environment; `ticket` is its part of the branch name. */
export const previewUrl = (environment: Environment, ticket: string): string | undefined =>
  environment.url?.replaceAll("<ticket>", encodeURIComponent(ticket));

/** The run that deploys to an environment of a deploy stage. */
export const deployName = (stage: string, environment: string) => `${stage}.${environment}`;

/** A human does the stage; nightmill records it. */
export interface ManualStage extends StageBase {
  kind: "manual";
  /** What its gate decides about, if `factory.yaml` says. */
  gateKind?: Exclude<GateKind, "deploy">;
}

/**
 * A command in the project's sandbox, without an agent. Only tasks have it. It
 * passes or fails and changes nothing, so there is nothing for a gate to decide.
 */
/** A pipeline of the repository's CI/CD; its inputs may hold `<ticket>`, `<branch>`, `<commit>`, `<environment>`. */
export interface PipelineStep {
  workflow?: string;
  /** `branch` (the ticket's), `default`, or a name. */
  ref: string;
  inputs: Record<string, string>;
  /** Minutes. */
  timeout: number;
}

export interface CommandStage {
  kind: "command";
  name: string;
  /** Never set: only stages of the pipeline have conditions, or send work back. */
  when?: undefined;
  onFail?: undefined;
  /** From the stage of the pipeline it runs for, such as a tests stage's suites. */
  limits?: StageLimits;
  command: string;
  network: string[];
  /** Instead of `command`, nightmill starts and follows this pipeline of the CI. */
  pipeline?: PipelineStep;
  /** It runs at the ticket's branch, as the suites of a test stage do. */
  atBranch?: true;
  /** Folders whose videos and pictures nightmill keeps at its end, also when it fails. */
  recordings?: string[];
}

/**
 * Merges the ticket's pull requests: by itself, where `risk.autoMerge` lets
 * it and no person approved the work, else a person does. Stages after it run
 * once it is merged.
 */
export interface MergeStage {
  kind: "merge";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  network: string[];
  settings: Record<string, unknown>;
}

/**
 * People approve the work so far: its approvers, or those whose roles decide
 * its kind of gate. Where the project lets changes of low risk pass by
 * themselves, it passes without them when the rated risk is low enough.
 */
export interface ApprovalStage extends StageBase {
  kind: "approval";
  /** What it decides about, for who may; `code` unless `factory.yaml` says. */
  gateKind?: "requirements" | "architecture" | "code";
  /** `false`: people approve, however low the risk. */
  autoApprove?: false;
  /**
   * How many different people approve. From 2 on, nobody who worked on the
   * change by hand counts, and it never passes by itself.
   */
  approvals?: number;
}

/**
 * An agent reviews the work so far and changes nothing. It passes when the
 * agent approves; otherwise the work goes back to the agent stage before it,
 * with the comments, up to `rounds` times; then a person decides.
 */
export interface ReviewStage {
  kind: "review";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  /** Default: the agent of the stage before it that did the work. */
  agent?: string;
  /** Resolved, `<provider>/<model>`. Default: the model of that stage. */
  model?: string;
  prompt?: string;
  rounds: number;
  network: string[];
  settings: Record<string, unknown>;
}

/**
 * Rates the risk of the change so far: by the rules of `risk`, and by an agent
 * where `risk.assess` asks for one. It passes always; the stages after it act
 * on the rating.
 */
export interface RiskStage {
  kind: "risk";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  network: string[];
  settings: Record<string, unknown>;
}

/** How bad a check's finding is, the worst first. */
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export { CHECK_COMMAND };

/**
 * A container image, by digest, looks at the change and reports findings: a
 * scanner or compliance tool that is not an agent. It gets the working copy
 * and changes nothing. It passes when no finding is as bad as `failOn`;
 * otherwise the work goes back, with the findings, as after a verification.
 */
export interface CheckStage {
  kind: "check";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  /** `<registry>/<name>@sha256:<digest>`. */
  image: string;
  /** What runs in it; default `nightmill-check`. */
  command: string[];
  /** Findings this bad, or worse, fail it. */
  failOn: Exclude<FindingSeverity, "info">;
  network: string[];
  /** Its settings, for the image to read in its task. */
  settings: Record<string, unknown>;
}

/**
 * Asks another system, such as a change management tool, and waits for its
 * answer: nightmill sends a signed request to `url`, and the system answers
 * at the run's callback, signed with the same key.
 */
export interface ExternalStage {
  kind: "external";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  /** The system it asks, and how. */
  system: ExternalSystem;
  /** Hours to wait for the answer. */
  answerWithin: number;
  /** None: the server calls, not a sandbox. */
  network: string[];
  /** Sent along in the request. */
  settings: Record<string, unknown>;
}

/**
 * What an `external` stage asks: an address that answers at nightmill's
 * callback, a pipeline of the repository's CI/CD, a Jira issue or a
 * ServiceNow change request. `secret` is `stages_<secret>` in nightmill's secrets.
 */
export type ExternalSystem =
  | { kind: "webhook"; url: string; secret: string }
  | { kind: "pipeline"; pipeline: PipelineStep }
  | {
      kind: "jira";
      url: string;
      email?: string;
      project: string;
      issueType: string;
      approved: string[];
      rejected: string[];
      fields: Record<string, unknown>;
      secret: string;
    }
  | {
      kind: "servicenow";
      url: string;
      user?: string;
      fields: Record<string, string>;
      secret: string;
    };

/** Tells channels that the ticket got here, and goes on at once. */
export interface NotifyStage {
  kind: "notify";
  name: string;
  description?: string;
  when?: Condition;
  from?: string;
  onFail?: OnFail;
  limits?: StageLimits;
  /** Names of the instance's notification channels (`notifications.<name>`). */
  to: string[];
  /** What it says; without it, where the ticket is. */
  message?: string;
  network: string[];
  settings: Record<string, unknown>;
}

export type Stage =
  | AgentStage
  | TestStage
  | DeployStage
  | ManualStage
  | CommandStage
  | MergeStage
  | NotifyStage
  | ApprovalStage
  | RiskStage
  | ReviewStage
  | CheckStage
  | ExternalStage;

/** Work nightmill starts by itself. Each time it gets a ticket whose pipeline is just `stage`. */
export interface Task {
  name: string;
  description?: string;
  on: Trigger;
  /** Its agent is told why work was sent back, and improves the principles. */
  learn?: true;
  /** Named like the task. */
  stage: AgentStage | CommandStage;
}

export interface FactoryConfig {
  version: 1;
  extends?: string;
  models: Record<string, string>;
  /** The image agents work in, if the project defines one. */
  sandbox?: { dockerfile: string; network: string[] };
  /** If set, the risk of a change counts at the gates. */
  risk?: RiskRules;
  /** Relations the architecture model must not have. */
  architecture?: { rules: ArchitectureRule[] };
  /** Nobody looks at the tickets of this pipeline: what would wait for a human ends them. */
  unattended?: true;
  /** What the organization's minimum gates changed here, for people to read. */
  limited?: string[];
  /** In pipeline order. */
  stages: Stage[];
  /**
   * The way between the stages, if it is not one after the other: the flow a
   * ticket keeps from its start. Without it, `stages` with their `edges`.
   */
  flow?: FlowGraph;
  /** The ways between the stages that `factory.yaml` writes, where they are not in order. */
  edges?: FlowEdge[];
  /** Stages that run side by side, as `edges` name them. */
  groups?: FlowGroup[];
  /** The organization's flow its pipeline is, as `org://<name>@<version>`; unset: its own. */
  flowRef?: string;
  /**
   * Which flow a ticket gets as it starts: the first rule whose `when` holds
   * for its labels; none, the pipeline above. Flows as `flowRef` writes them,
   * or `own`.
   */
  flowRules?: { when: Condition; flow: string }[];
  /** The pipelines of the flows the rules name, by those names. */
  alternatives?: Record<string, FlowPipeline>;
  tasks: Task[];
  principles: string[];
  /** Test suites by name, as `suites` in `factory.yaml` defines them. */
  suites: Record<
    string,
    {
      description?: string;
      command: string;
      network: string[];
      recordings?: string;
      hidden?: true;
      /** One of the organization's required checks. */
      required?: true;
    }
  >;
  /** `org://<name>`: skills of the organization's policies. */
  skills: string[];
  /** Paths no agent may change; a run that changes one is refused. */
  protected?: string[];
  /** Commits of history a run's workspace gets; without it, the whole history. */
  history?: number;
  /** `comment`: the evidence package goes to the change request once the ticket is done. */
  evidence?: { comment?: true };
  /** What sends the work back besides reviews, while the pull request waits. */
  pullRequest?: { failedChecks?: true; comments?: true };
}

/** Whether `path` is one no agent may change in this project. */
export function isProtected(config: Pick<FactoryConfig, "protected">, path: string): boolean {
  return (config.protected ?? []).some((pattern) => path === pattern || matchesGlob(path, pattern));
}

/**
 * The configuration as it applies to a ticket: the project's pipeline, or the
 * single stage of the task that made the ticket. A task that is gone leaves no
 * stages, so its ticket can only be cancelled or end with its change request.
 */
export function pipelineOf(config: FactoryConfig, task: string | null): FactoryConfig {
  if (task === null) return config;
  const found = config.tasks.find(({ name }) => name === task);
  // Its one stage is its whole flow: the pipeline's ways do not count for it.
  const { edges: _, groups: __, flowRules: ___, alternatives: ____, ...rest } = config;
  return { ...rest, stages: found === undefined ? [] : [found.stage] };
}

/** What a flow gives a project: its stages, and the ways between them. */
export type FlowPipeline = Pick<FactoryConfig, "stages" | "edges" | "groups" | "flowRef">;

/**
 * The flow a ticket with these labels gets as it starts: the first of the
 * project's rules that holds, or undefined for its default.
 */
export function chooseFlow(config: FactoryConfig, labels: readonly string[]): string | undefined {
  const facts = { paths: undefined, labels, risk: undefined };
  return config.flowRules?.find((rule) => holds(rule.when, facts) === true)?.flow;
}

/**
 * The project's configuration with the pipeline of the flow `flow`: its
 * default for none, or the one its rules named. Undefined if the project no
 * longer names it.
 */
export function pipelineFor(config: FactoryConfig, flow: string | null | undefined) {
  if (flow === null || flow === undefined || flow === (config.flowRef ?? "own")) return config;
  const other = config.alternatives?.[flow];
  if (other === undefined) return undefined;
  const { edges: _, groups: __, flowRef: ___, ...rest } = config;
  return { ...rest, ...other } satisfies FactoryConfig;
}

/** The principals that may decide a gate about a change of this risk. */
export function gatePrincipals(config: FactoryConfig, gate: Gate, risk?: Risk): string[] {
  const special = config.risk?.approvers ?? [];
  return risk?.level === "high" && special.length > 0 ? special : gate.approvers;
}

type ValidInput = z.output<typeof FactoryInput>;
type ValidStage = ValidInput["stages"][string];

function gate(mode: GateMode | undefined, approvers: string[] | undefined): Gate {
  const resolved = mode ?? DEFAULT_GATE;
  return { mode: resolved, approvers: resolved === "auto" ? [] : (approvers ?? []) };
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function list(value: string | string[] | undefined): string[] {
  return typeof value === "string" ? [value] : (value ?? []);
}

function normalizeStage(input: ValidInput, name: string, stage: ValidStage): Stage {
  const base = {
    name,
    ...optional("description", stage.description),
    ...optional("when", stage.when),
    ...optional("onFail", stage.onFail),
    ...optional("limits", stage.limits),
    network: list(stage.network),
    settings: stage.with ?? {},
  };

  if (stage.environments !== undefined) {
    return {
      ...base,
      kind: "deploy",
      environments: Object.entries(stage.environments).map(([envName, env]) => {
        const script = deployScript(envName, env);
        const run = script !== undefined && {
          command: script,
          network: [...new Set([...base.network, ...list(env.network)])],
        };
        return {
          name: envName,
          gate: gate(env.gate, env.approvers),
          ...(run && { run }),
          ...(env.pipeline !== undefined && {
            pipeline: {
              ...(env.pipeline.workflow !== undefined && { workflow: env.pipeline.workflow }),
              ref: env.pipeline.ref ?? "branch",
              inputs: env.pipeline.inputs ?? {},
              timeout: env.pipeline.timeout ?? 60,
            },
          }),
          ...(env.url !== undefined && { url: env.url }),
        };
      }),
    };
  }

  const withGate = { ...base, gate: gate(stage.gate, stage.approvers) };
  const resolve = (name: string) => {
    const model = name.includes("/") ? name : input.models?.[name];
    if (model === undefined) throw new Error(`unresolved model alias "${name}" (validate first)`);
    return model;
  };
  if (stage.kind === "review") {
    return {
      ...base,
      kind: "review",
      ...optional("agent", stage.agent),
      ...optional("model", stage.model === undefined ? undefined : resolve(stage.model)),
      ...optional("prompt", stage.prompt),
      rounds: stage.rounds ?? 1,
    };
  }
  if (stage.agent !== undefined) {
    const ref = stage.model ?? "default";
    const model = resolve(ref);
    const review = stage.agentReview === true ? {} : stage.agentReview;
    return {
      ...withGate,
      kind: "agent",
      agent: stage.agent,
      model,
      ...optional("prompt", stage.prompt),
      mcp: stage.mcp ?? [],
      ...optional("autoApprove", stage.autoApprove),
      ...optional("delivers", stage.delivers === undefined ? undefined : list(stage.delivers)),
      ...optional("questions", stage.questions),
      ...optional("verifies", stage.uses === undefined ? stage.verifies : true),
      ...optional(
        "uses",
        stage.uses?.startsWith("org://") ? undefined : (stage.uses as BuiltinStage | undefined),
      ),
      ...optional("gateKind", stage.gateKind as "requirements" | "architecture" | undefined),
      ...optional(
        "agentReview",
        review && {
          agent: review.agent ?? stage.agent,
          model: review.model === undefined ? model : resolve(review.model),
          ...optional("prompt", review.prompt),
          network: list(review.network),
          rounds: review.rounds ?? 1,
        },
      ),
    };
  }
  if (stage.suites !== undefined) {
    const defined = stage.suites.flatMap((suite) => {
      const found = input.suites?.[suite];
      return found === undefined ? [] : [{ name: suite, ...found }];
    });
    const recordings = [
      ...new Set(defined.flatMap((suite) => (suite.recordings ? [suite.recordings] : []))),
    ];
    const run = defined.length === stage.suites.length && {
      command: suitesScript(defined),
      network: [...new Set([...base.network, ...defined.flatMap((suite) => list(suite.network))])],
      ...(recordings.length > 0 && { recordings }),
    };
    const hidden = defined.length > 0 && defined.every((suite) => suite.hidden === true);
    return {
      ...withGate,
      kind: "tests",
      suites: stage.suites,
      ...(run && { run }),
      ...(hidden && { hidden: true as const }),
    };
  }
  if (stage.uses !== undefined && isBuiltinCheck(stage.uses)) {
    return {
      ...base,
      kind: "check",
      image: builtinCheckImage(stage.uses),
      command: [CHECK_COMMAND],
      failOn: stage.failOn ?? "high",
    };
  }
  if (stage.kind === "check") {
    return {
      ...base,
      kind: "check",
      image: stage.image as string,
      command: stage.command ?? [CHECK_COMMAND],
      failOn: stage.failOn ?? "high",
    };
  }
  if (stage.kind === "external") {
    return {
      ...base,
      network: [],
      kind: "external",
      system: externalSystem(stage),
      answerWithin: stage.answerWithin ?? 72,
    };
  }
  if (stage.kind === "merge") return { ...base, kind: "merge" };
  if (stage.kind === "risk") return { ...base, kind: "risk" };
  if (stage.kind === "approval") {
    return {
      ...base,
      gate: { mode: "review", approvers: stage.approvers ?? [] },
      kind: "approval",
      ...optional("gateKind", stage.gateKind as ApprovalStage["gateKind"]),
      ...optional("autoApprove", stage.autoApprove),
      ...(stage.approvals !== undefined && stage.approvals > 1 && { approvals: stage.approvals }),
    };
  }
  if (stage.kind === "notify") {
    return { ...base, kind: "notify", to: list(stage.to), ...optional("message", stage.message) };
  }
  return { ...withGate, kind: "manual", ...optional("gateKind", stage.gateKind) };
}

function normalizeTrigger(on: NonNullable<ValidInput["tasks"]>[string]["on"]): Trigger {
  if (on.schedule !== undefined) {
    return { type: "schedule", schedule: on.schedule, timeZone: on.timeZone ?? "UTC" };
  }
  if (on.tag !== undefined) return { type: "tag", pattern: on.tag };
  if (on.alert !== undefined) return { type: "alert" };
  if (on.readiness !== undefined) return { type: "readiness" };
  if (on.followUps !== undefined) return { type: "follow-ups" };
  if (on.pullRequest !== undefined) {
    const { authors = [], branches } = on;
    return { type: "pull-request", event: on.pullRequest, authors, branches: list(branches) };
  }
  return { type: "push" };
}

function normalizeTask(
  input: ValidInput,
  name: string,
  { description, on, command, pipeline, learn, ...stage }: NonNullable<ValidInput["tasks"]>[string],
): Task {
  return {
    name,
    ...optional("description", description),
    on: normalizeTrigger(on),
    ...optional("learn", learn),
    stage:
      pipeline !== undefined
        ? {
            kind: "command",
            name,
            command: "",
            network: [],
            pipeline: {
              ...(pipeline.workflow !== undefined && { workflow: pipeline.workflow }),
              ref: pipeline.ref ?? "default",
              inputs: pipeline.inputs ?? {},
              timeout: pipeline.timeout ?? 60,
            },
          }
        : command === undefined
          ? ({
              ...normalizeStage(input, name, stage),
              // What agents are told is for a person to approve, and so is work on an alert:
              // anyone who can make the software fail can write what it says. A follow-up's
              // agent proposed it after reading what others wrote.
              ...((learn || on.alert !== undefined || on.followUps !== undefined) && {
                autoApprove: false as const,
              }),
            } as AgentStage)
          : { kind: "command", name, command, network: list(stage.network) },
  };
}

/** How to rate changes to this project, also if it says nothing about risk. */
export function riskRules(config: FactoryConfig): RiskRules {
  const stages = [...config.stages, ...config.tasks.map(({ stage }) => stage)];
  const prompts = stages.flatMap((stage) =>
    stage.kind === "agent" ? [stage.prompt, stage.agentReview?.prompt] : [],
  );
  const paths = [
    ...config.principles,
    ...prompts,
    config.risk?.assess?.prompt,
    config.sandbox?.dockerfile,
  ].flatMap((file) => (file?.startsWith("repo://") ? [file.slice("repo://".length)] : []));
  return { ...(config.risk ?? DEFAULT_RISK), instructions: paths };
}

type ValidRisk = z.output<typeof RiskInput>;

/** Setting by setting, the project's word counts; but what is critical for the company stays so. */
function normalizeRisk(
  project: ValidRisk = {},
  company: ValidRisk = {},
  models: Record<string, string> = {},
  agentModels: Readonly<Record<string, string>> = {},
): RiskRules {
  const input = { ...company, ...project };
  const assess =
    input.assess === "agent" ? {} : input.assess === "rules" ? undefined : input.assess;
  const modelOf = (model: string | undefined) => model && (models[model] ?? model);
  const agentModelOf = (agent: string | undefined) =>
    agent !== undefined && Object.hasOwn(agentModels, agent) ? agentModels[agent] : undefined;
  return {
    ...DEFAULT_RISK,
    ...optional(
      "assess",
      assess && {
        ...optional("agent", assess.agent),
        // Its own model, else its agent's, as for stages; without either, the stage's.
        ...optional("model", modelOf(assess.model ?? agentModelOf(assess.agent))),
        ...optional("prompt", assess.prompt),
      },
    ),
    autoApprove: input.autoApprove ?? DEFAULT_RISK.autoApprove,
    autoMerge: input.autoMerge ?? DEFAULT_RISK.autoMerge,
    requireChecks: input.requireChecks ?? DEFAULT_RISK.requireChecks,
    mergeMethod: input.mergeMethod ?? DEFAULT_RISK.mergeMethod,
    critical: [...new Set([...(company.critical ?? []), ...(project.critical ?? [])])],
    // As the critical paths: a project cannot take away the company's labels.
    labels: strictestLabels(company.labels, project.labels),
    harmless: input.harmless ?? DEFAULT_RISK.harmless,
    maxLines: input.maxLines ?? DEFAULT_RISK.maxLines,
    approvers: input.approvers ?? DEFAULT_RISK.approvers,
  };
}

function strictestLabels(
  ...all: (Record<string, "medium" | "high"> | undefined)[]
): Record<string, RiskLevel> {
  const labels: Record<string, RiskLevel> = {};
  for (const [label, level] of all.flatMap((each) => Object.entries(each ?? {}))) {
    const key = label.toLowerCase();
    const before = labels[key];
    if (before === undefined || atMost(before, level)) labels[key] = level;
  }
  return labels;
}

/** What a company sets for all its projects. A project's own settings come first. */
export interface FactoryDefaults {
  risk?: ValidRisk;
  /** What no project can go below, whatever it says. */
  minimum?: Minimum;
  /**
   * The company's model aliases, such as `default`; the project's own of the
   * same name come first.
   */
  models?: Readonly<Record<string, string>>;
  /** The models the project may use; outside them, it uses its default. */
  modelLimits?: ModelLimits;
  /**
   * The model of each agent, by its name: what its stages use when they name
   * none of their own, before `default`. An alias or `<provider>/<model>`.
   */
  agentModels?: Readonly<Record<string, string>>;
  /**
   * The organization's library of stages, by name: a stage of `factory.yaml`
   * that `uses: org://<name>` is that stage, with all its settings.
   */
  stages?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /**
   * The organization's flows, by name: their published versions, each with
   * `stages` and `edges` as `factory.yaml` writes them.
   */
  flows?: Readonly<Record<string, LibraryFlow>>;
  /** The agent that does the work of nightmill's flows where `flows.agent` names none. */
  flowAgent?: string;
  /** Which flows the organization lets the project's tickets take; none: any. */
  flowPolicy?: FlowPolicy;
}

/**
 * `enforced`: the project's tickets take `flow`, or that of the first rule
 * their labels match, and the project names none. `choose`: the project
 * names its flows, only among `offer`: `org://<name>` or `nightmill://<name>`
 * offers each version of it, one with `@<version>` only that one.
 */
export type FlowPolicy =
  | {
      mode: "enforced";
      flow: string;
      rules?: readonly { labels: readonly string[]; flow: string }[];
    }
  | { mode: "choose"; offer: readonly string[] };

/** A flow of the organization's, as projects read it. */
export interface LibraryFlow {
  versions: readonly {
    version: number;
    stages: Readonly<Record<string, unknown>>;
    edges?: readonly unknown[] | undefined;
  }[];
}

/** Turns input that passed `FactoryInput` validation into a `FactoryConfig`. */
export function normalizeFactory(input: ValidInput, defaults: FactoryDefaults = {}): FactoryConfig {
  const config = normalizeOwn(input, defaults);
  return defaults.minimum ? applyMinimum(config, defaults.minimum) : config;
}

function normalizeOwn(input: ValidInput, defaults: FactoryDefaults): FactoryConfig {
  const hasRisk = input.risk !== undefined || defaults.risk !== undefined;
  return {
    version: input.version,
    ...optional("extends", input.extends),
    models: input.models ?? {},
    ...optional(
      "sandbox",
      input.sandbox && {
        dockerfile: input.sandbox.dockerfile,
        network: list(input.sandbox.network),
      },
    ),
    ...(hasRisk && {
      risk: normalizeRisk(input.risk, defaults.risk, input.models, defaults.agentModels),
    }),
    ...optional(
      "architecture",
      input.architecture && {
        rules: input.architecture.rules.flatMap(({ deny, because }) => {
          const parsed = parseRule(deny);
          return parsed === undefined ? [] : [{ deny: deny.trim(), ...parsed, because }];
        }),
      },
    ),
    stages: Object.entries(input.stages).map(([name, stage]) => normalizeStage(input, name, stage)),
    ...flowEdgesOf(input),
    ...(input.flows?.default !== undefined &&
      input.flows.default !== "own" && { flowRef: input.flows.default }),
    ...(input.flows?.rules && {
      flowRules: input.flows.rules.map(({ when, flow }) => ({ when, flow })),
    }),
    tasks: Object.entries(input.tasks ?? {}).map(([name, task]) =>
      normalizeTask(input, name, task),
    ),
    principles: input.principles ?? [],
    suites: Object.fromEntries(
      Object.entries(input.suites ?? {}).map(([name, suite]) => [
        name,
        {
          ...optional("description", suite.description),
          command: suite.command,
          network: list(suite.network),
          ...optional("recordings", suite.recordings),
          ...(suite.hidden && { hidden: true as const }),
        },
      ]),
    ),
    skills: input.skills ?? [],
    ...optional("protected", input.protected),
    ...optional("history", input.history),
    ...(input.evidence?.comment && { evidence: { comment: true as const } }),
    ...((input.pullRequest?.failedChecks || input.pullRequest?.comments) && {
      pullRequest: {
        ...(input.pullRequest?.failedChecks && { failedChecks: true as const }),
        ...(input.pullRequest?.comments && { comments: true as const }),
      },
    }),
  };
}

/**
 * The edges `factory.yaml` writes, with `start` and `end` as the flow's own
 * ends, and the groups of stages side by side they name, at their nodes.
 */
function flowEdgesOf(input: ValidInput): Pick<FactoryConfig, "edges" | "groups"> {
  if (input.edges === undefined) return {};
  const listed = Object.keys(input.stages);
  const groups = new Map<string, FlowGroup>();
  const node = (names: string[], end: "start" | "end") => {
    const [one = ""] = names;
    if (names.length === 1) return one === end ? (end === "start" ? START : END) : one;
    const id = groupNode(names);
    if (!groups.has(id)) {
      const stages = listed.filter((name) => names.includes(name));
      groups.set(id, { node: id, stages, join: "all" });
    }
    return id;
  };
  const edges = input.edges.map((edge): FlowEdge => {
    const { from, to, on, join, when } = edgeEnds(edge);
    const start = node(from, "start");
    const group = groups.get(start);
    if (group !== undefined && join !== undefined) group.join = join;
    return { from: start, to: node(to, "end"), on, ...optional("when", when) };
  });
  return { edges, ...(groups.size > 0 && { groups: [...groups.values()] }) };
}

/** What an environment's run does, as the schema takes it. */
interface DeploySteps {
  command?: string | undefined;
  check?: string | undefined;
  canary?:
    | { command: string; check: string; watch: number; every?: number | undefined }
    | undefined;
  after?: string | string[] | undefined;
  rollback?: string | undefined;
}

/**
 * The script that deploys to an environment: the canary and its watch, the
 * rollout, its check and what comes after, each a step of its own in the log.
 * When the canary, the rollout or the check fails, `rollback` runs first.
 * Undefined if a human deploys.
 */
export function deployScript(environment: string, steps: DeploySteps): string | undefined {
  const plain = [
    ...(steps.command === undefined
      ? []
      : [{ name: `deploy to ${environment}`, command: steps.command }]),
    ...(steps.check === undefined ? [] : [{ name: `check ${environment}`, command: steps.check }]),
  ];
  if (plain.length === 0) return undefined;
  const after = list(steps.after);
  if (steps.canary === undefined && after.length === 0 && steps.rollback === undefined) {
    return suitesScript(plain, "step");
  }
  const rollback = steps.rollback?.trim();
  const failed = (name: string, rolls: boolean) =>
    `if [ "$status" -ne 0 ]; then echo "nightmill: step ${name} failed";${
      rolls && rollback !== undefined
        ? ' nightmill_failed="$status"; nightmill_rollback; exit "$nightmill_failed";'
        : ' exit "$status";'
    } fi`;
  const run = (command: string) => [
    "set +e",
    "(",
    "set -e",
    command.trim(),
    ")",
    "status=$?",
    "set -e",
  ];
  const step = (name: string, command: string, rolls: boolean) =>
    [`echo "nightmill: step ${name}"`, ...run(command), failed(name, rolls)].join("\n");
  const parts: string[] = [];
  if (rollback !== undefined) {
    parts.push(
      [
        "nightmill_rollback() {",
        `echo "nightmill: rolling back ${environment}"`,
        ...run(rollback),
        `if [ "$status" -ne 0 ]; then echo "nightmill: rolling back ${environment} failed"; else echo "nightmill: rolled back ${environment}"; fi`,
        "}",
      ].join("\n"),
    );
  }
  const { canary } = steps;
  if (canary !== undefined) {
    const watch = `watch the canary of ${environment}`;
    parts.push(
      step(`canary of ${environment}`, canary.command, true),
      [
        `echo "nightmill: step ${watch} for ${canary.watch} minutes"`,
        `nightmill_end=$(( $(date +%s) + ${canary.watch * 60} ))`,
        "while :; do",
        ...run(canary.check),
        failed(watch, true),
        'if [ "$(date +%s)" -ge "$nightmill_end" ]; then break; fi',
        `sleep ${canary.every ?? 60}`,
        "done",
        `echo "nightmill: the canary of ${environment} held"`,
      ].join("\n"),
    );
  }
  for (const { name, command } of plain) parts.push(step(name, command, true));
  after.forEach((command, index) => {
    parts.push(
      step(
        after.length === 1 ? `after ${environment}` : `after ${environment} (${index + 1})`,
        command,
        false,
      ),
    );
  });
  parts.push(`echo "nightmill: all steps passed"`);
  return parts.join("\n");
}

/**
 * One script for the suites of a test stage: each in its order, each in a
 * subshell, stopping at the first that fails. Its output says which one that was.
 * The status is checked apart: within `( … ) || …`, `set -e` would not apply.
 */
export function suitesScript(
  suites: { name: string; command: string }[],
  word: "suite" | "step" = "suite",
): string {
  return suites
    .map(({ name, command }) =>
      [
        `echo "nightmill: ${word} ${name}"`,
        "set +e",
        "(",
        "set -e",
        command.trim(),
        ")",
        "status=$?",
        "set -e",
        `if [ "$status" -ne 0 ]; then echo "nightmill: ${word} ${name} failed"; exit "$status"; fi`,
      ].join("\n"),
    )
    .concat(`echo "nightmill: all ${word}s passed"`)
    .join("\n");
}

export function externalSystem(stage: ValidStage): ExternalSystem {
  const secret = stage.secret as string;
  const origin = (url: string) => url.replace(/\/$/, "");
  if (stage.pipeline !== undefined) {
    const { workflow, ref, inputs } = stage.pipeline;
    return {
      kind: "pipeline",
      pipeline: {
        ...(workflow !== undefined && { workflow }),
        ref: ref ?? "branch",
        inputs: inputs ?? {},
        // Unused: the stage waits `answerWithin`.
        timeout: (stage.answerWithin ?? 72) * 60,
      },
    };
  }
  if (stage.jira !== undefined) {
    const { url, email, project, issueType, approved, rejected, fields } = stage.jira;
    return {
      kind: "jira",
      url: origin(url),
      ...(email !== undefined && { email }),
      project,
      issueType: issueType ?? "Task",
      approved,
      rejected,
      fields: fields ?? {},
      secret,
    };
  }
  if (stage.servicenow !== undefined) {
    const { url, user, fields } = stage.servicenow;
    return {
      kind: "servicenow",
      url: origin(url),
      ...(user !== undefined && { user }),
      fields: fields ?? {},
      secret,
    };
  }
  return { kind: "webhook", url: stage.url as string, secret };
}
