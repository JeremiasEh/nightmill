/** What the API answers. Times are ISO 8601, costs millionths of a US dollar. */
import type {
  FlowPicture,
  GateKind,
  GateMode,
  PublishedChange,
  Question,
  Risk,
  RunStatus,
  StagePhase,
  TicketEvent,
  TicketStatus,
} from "@nightmill/core";
import type {
  ArchitectureDelta,
  ElementChange,
  ModelView,
  RelationChange,
} from "../architecture/model.js";
import type { AutonomyView } from "../factory/autonomy.js";
import type { BudgetStatus } from "../factory/budget.js";
import type { Changes, FileChange } from "../factory/changes.js";
import type { DeliveryWeek } from "../factory/delivery.js";
import type { Eval, EvalItem, Outcome, Quality } from "../factory/evals.js";
import type { FailureView } from "../factory/failures.js";
import type { Role } from "./roles.js";

export type {
  ArchitectureDelta,
  BudgetStatus,
  Changes,
  ElementChange,
  Eval,
  EvalItem,
  FileChange,
  ModelView,
  Outcome,
  Quality,
  RelationChange,
  Role,
};

export interface SessionView {
  user: { id: string; email: string; name: string };
  /** What the account's roles reach together. */
  role: Role;
  /** Its roles, by name, such as `product-owner`; see `RolesView`. */
  roles: string[];
  /** The kinds of gates its roles decide. */
  gates: GateKind[];
  /** Whether it answers what agents ask, also at stages whose gates it does not decide. */
  answers: boolean;
  /** Projects where the account has more than `role`, by slug. */
  projectRoles: Record<string, Role>;
  /** Without one, the account only signs in through the OpenID Connect provider. */
  hasPassword: boolean;
  /** This server's version; `dev` for a build that is not a release. */
  version: string;
}

/** How one can sign in, besides e-mail address and password. */
export interface LoginView {
  oidc: { name: string } | null;
  /** Nobody is administrator yet: the first one is set up with the code from the server's log. */
  setup: boolean;
}

/**
 * Why a login at the provider did not work, as `?login=` in the address:
 * - `email`: no address, or not verified
 * - `role`: known, but without any access here
 * - `taken`: the address belongs to somebody else's account
 */
export type LoginProblem = "failed" | "unavailable" | "email" | "role" | "taken";

export interface ProjectView {
  slug: string;
  name: string;
  repositoryUrl: string | null;
  /** Number of tickets per status; statuses without tickets are left out. */
  tickets: Partial<Record<TicketStatus, number>>;
  costMicroUsd: number;
  /** The project's limits; empty without any. */
  budgets: BudgetStatus[];
  /** Taken out of nightmill: its history stays. */
  removed: boolean;
  /**
   * Why nightmill cannot read its tickets, and since when; null while it can.
   * The reason only for administrators: it may name hosts of the network.
   */
  problem?: { reason: string | null; since: string } | null;
  /** Whether it approves and merges by itself, or nightmill tightened that; null if unknown. */
  autonomy?: AutonomyView | null;
}

/** A project as an administrator sets it up: what nightmill keeps, and its pipeline. */
export interface ProjectSettingsView {
  slug: string;
  name: string | null;
  /** `<host>/<path>`. */
  repository: string;
  url: string;
  /** Name of its code host under `scm`. */
  scm: string;
  /** Its other repositories, which its agents read, by name. Set in the settings. */
  /** Its other repositories; `scm` only where it is not the project's. */
  repositories: {
    name: string;
    repository: string;
    url: string;
    scm: string | null;
    /** Its agents change it, too. */
    write: boolean;
    /** No agent gets it: only test suites and deploy steps, such as protected acceptance tests. */
    hidden: boolean;
  }[];
  tracker: {
    /** `git`, `github`, `gitlab`, `jira`, `linear` or another plugin. */
    plugin: string;
    /** Whether it has settings of its own, which only the settings show. */
    settings: boolean;
    /** The plugin for the issues of its repository, if its host has them. */
    issues: string | null;
    /** The settings of `jira` and `linear`, which the web interface changes; null for others. */
    with: Record<string, string> | null;
  };
  /** Path of its `factory.yaml`. */
  factory: string;
  budget: { dayUsd?: number | undefined; monthUsd?: number | undefined } | null;
  /** Who gets which role in this project, besides their own. */
  roles: Record<string, string[]>;
  /** As nightmill read `factory.yaml` last; null if it could not. */
  pipeline: {
    stages: {
      name: string;
      kind:
        | "agent"
        | "tests"
        | "deploy"
        | "manual"
        | "merge"
        | "notify"
        | "risk"
        | "approval"
        | "review"
        | "check"
        | "external";
      /** Null for a deploy stage: its environments have gates. */
      gate: GateMode | null;
      approvers: string[];
      gateKind: GateKind;
      /** The stage of the organization's library it is, as `org://<name>`. */
      from: string | null;
      agent: string | null;
      model: string | null;
      environments: { name: string; gate: GateMode }[];
    }[];
    /** Up to which risk nightmill approves by itself; null without risk rules. */
    autoApprove: string | null;
    autoMerge: boolean;
    /** What sends the work back while its pull request waits, besides reviews. */
    pullRequest: { failedChecks: boolean; comments: boolean };
    tasks: string[];
    /** The organization's flow its stages are, as `org://<name>@<version>`; null for its own. */
    flow: string | null;
    /** Other flows some tickets get, by their labels: the flow, the labels that choose it in words, and how it runs. */
    flowRules: { flow: string; when: string; picture: FlowPicture | null }[];
    /** How its tickets' flow runs, where no rule chooses another. */
    picture: FlowPicture;
    /** Whether a task works on the readiness check's findings: `on: { readiness: true }`. */
    readinessTask: boolean;
    /** What the organization's minimum gates change here. */
    limited: string[];
  } | null;
  /** Why nightmill cannot read its repository or `factory.yaml`. */
  problem: string | null;
}

export interface ProjectsSettingsView {
  projects: ProjectSettingsView[];
  /** False where nightmill.yaml sets the projects, or the settings are locked. */
  changeable: boolean;
  source: "file" | "store" | "default";
}

/** Work nightmill starts by itself, from a project's `factory.yaml`. */
export interface TaskView {
  project: string;
  name: string;
  description: string | null;
  /** What starts it, in words. */
  trigger: string;
  /** When it is due next; null without a schedule. */
  next: string | null;
  /** Whether it can be started by hand. Not if it needs a pull request to work on. */
  startable: boolean;
  /** Why nightmill cannot tell whether it is due. */
  problem: string | null;
  /** Its last ticket has to end before it can start again. */
  busy: boolean;
  /** Its latest ticket. */
  last: { id: string; externalId: string; status: TicketStatus; createdAt: string } | null;
}

/** What the runs of a stage with a model cost in a period. */
export interface CostView {
  project: string;
  stage: string;
  model: string | null;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
}

export interface TicketView {
  id: string;
  project: string;
  /** The ticket's id in its tracker. */
  externalId: string;
  url: string | null;
  title: string;
  status: TicketStatus;
  stage: string | null;
  /** In a deploy stage: the environment it deploys to, or waits at. */
  environment: string | null;
  phase: StagePhase | null;
  /** Number of the current run of the stage. A decision must name it. */
  attempt: number;
  /** Why the ticket waits or stopped. */
  reason: string | null;
  /** The pull request with the latest work. */
  change: PublishedChange | null;
  /** Of the published work; null if there is none, or it is not known. */
  risk: Risk | null;
  /** Set if it repeats a run of another ticket, to compare them. */
  replay: { run: string; ticket: string; promptRef: string | null } | null;
  /** In `question`: what the agent asks before it works. */
  questions: Question[] | null;
  /** At a gate: what the agent says about the work to decide on. */
  summary: string | null;
  /** When the ticket got into its current state. */
  since: string;
  costMicroUsd: number;
  createdAt: string;
  updatedAt: string;
  /**
   * What the account may do now: decide the gate the ticket waits at, or
   * answer its agent. Named approvers, its roles and those it has in the
   * project count, as when it does so. In lists, only for waiting tickets.
   */
  may?: { decide: boolean; answer: boolean };
}

export interface RunView {
  id: string;
  stage: string;
  attempt: number;
  status: RunStatus;
  agent: string | null;
  model: string | null;
  /** The model it ran instead of, because that model's provider failed the try before. */
  failoverFrom: string | null;
  /** A deployment by the repository's CI/CD: the page of the pipeline nightmill started. */
  pipelineUrl: string | null;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  /** Whether it can be done again with another model or prompt. */
  repeatable: boolean;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TicketEventView {
  id: number;
  at: string;
  actor: { type: string; name: string };
  stage: string | null;
  event: TicketEvent;
  /** Why the event changed nothing. */
  ignored?: string;
}

export interface TicketDetailView extends TicketView {
  /** Set if its merged change failed afterwards: reverted, or reported by a person. */
  failure?: FailureView | null;
  runs: RunView[];
  history: TicketEventView[];
  /** Its stages in order, with the environments of deploy stages; null if the project is gone. */
  pipeline?: PipelineStepView[] | null;
  /** Where it can be looked at: environments it was deployed to that name an address. */
  previews?: { stage: string; environment: string; url: string }[];
  /** The flow it takes, as a picture; null if the project is gone. */
  flow?: FlowPicture | null;
}

export interface PipelineStepView {
  name: string;
  kind:
    | "agent"
    | "tests"
    | "deploy"
    | "manual"
    | "command"
    | "merge"
    | "notify"
    | "risk"
    | "approval"
    | "review"
    | "check"
    | "external";
  /** For a deploy stage, in rollout order. */
  environments: string[];
  /** What its gate decides about, for who may decide it. */
  gate: GateKind;
  /** Why the ticket left it out, if a condition did. */
  skipped?: string;
  /** Where it runs side by side with other stages: how far its run is. */
  alongside?: "running" | "passed" | "failed";
}

/** The roles there are, and who may change them. */
export interface RolesView {
  roles: {
    name: string;
    title: string;
    description: string | null;
    access: Role;
    gates: GateKind[];
    answers: boolean;
    /** viewer, reviewer and admin: always there, and never changed. */
    builtIn: boolean;
    /** How many accounts have it. */
    people: number;
  }[];
  /** False when nightmill.yaml sets `roles`, or the settings are locked. */
  changeable: boolean;
}

export type LogEntry = { at: string } & (
  | { kind: "message"; text: string }
  | { kind: "tool"; name: string; input: string }
  | { kind: "result"; outcome: string; text: string }
  /** Output that is not an event of the agent, and remarks of nightmill. */
  | { kind: "output"; stream: "stdout" | "stderr" | "nightmill"; text: string }
);

export interface RunLogView {
  entries: LogEntry[];
  /** Where these entries start. Not what was asked for if the log was started again: show it anew. */
  start: number;
  /** Ask with `after=<next>` for what follows. */
  next: number;
  /** There is more to read right now. */
  more: boolean;
  /** The run is over: without `more`, this is the end of the log. */
  ended: boolean;
  /** The log was deleted because of its age. */
  deleted: boolean;
}

export interface ErrorView {
  error: string;
}

/** `GET /settings`: the settings that count, and where each comes from. */
export interface SettingsView {
  version: number;
  locked: boolean;
  /** `settings.fromFile`: what nightmill.yaml sets counts (configuration as code). */
  fromFile: boolean;
  sources: Record<string, "file" | "store" | "default">;
  /** Set differently in nightmill.yaml, which nightmill does not read for them. */
  ignored: string[];
  settings: Record<string, unknown>;
  stored: Record<string, unknown>;
}

/** What an administrator, or the setup, did to nightmill. */
export interface AuditEventView {
  id: number;
  /** An e-mail address, or `the command line`, `the setup code`, `the identity provider`. */
  actor: string;
  /** Dotted, e.g. `user.added`, `settings.stored`. */
  action: string;
  subject: string | null;
  details: Record<string, unknown>;
  at: string;
}

/** A stored version of the settings, newest first. */
export interface SettingsVersionView {
  version: number;
  author: string;
  comment: string;
  createdAt: string;
  /** The stored settings as a whole, as `nightmill config export` writes them. */
  settings: Record<string, unknown>;
}

/** `POST /setup/github`: what the browser posts to GitHub. */
export interface GitHubAppForm {
  action: string;
  manifest: string;
}

/** `GET /setup/repositories`: what a new project can work on. */
export interface RepositoryChoiceView {
  scm: string;
  repository: string;
  private: boolean;
  project: string | null;
}

/** `GET /users`: who may use the web interface. */
export interface UserView {
  email: string;
  name: string;
  /** What its roles reach; null: none nightmill knows. */
  role: Role | null;
  /** Its roles, by name. */
  roles: string[];
  /** `password`: made here; `provider`: signs in through OpenID Connect, which decides the role. */
  login: "password" | "provider";
  lastSeenAt: string | null;
}

/** A password nightmill picked, shown this once. */
/** A backup in the deployment's `backups/`. */
export interface BackupView {
  name: string;
  /** `failed`: it did not restore, and does not count. */
  kind: "backup" | "before-restore" | "failed";
  at: string;
  bytes: number;
}

/** The backups that the deployment makes; `tracked: false` where it makes none. */
/** Copies of the backups elsewhere, and how the latest attempt went. */
export interface CopiesView {
  /** Such as `s3://bucket/nightmill/`. */
  where: string;
  keep: number;
  /** When it last looked; not yet after a start. */
  checkedAt?: string | undefined;
  /** Why the latest attempt failed. */
  error?: string | undefined;
  /** Newest first. */
  copies: { name: string; at: string }[];
}

/** The guided setup: the answers so far, and whether it is done. */
export interface OnboardingView {
  answers: {
    scale?: "solo" | "team" | "company" | undefined;
    codeHost?: "github" | "gitlab" | "bitbucket" | undefined;
    autonomy?: "none" | "low" | "medium" | undefined;
    preset?: "direct" | "story" | "architecture" | undefined;
    monthUsd?: number | undefined;
    models?: "anthropic" | "claude" | "openai" | "bedrock" | "vertex" | "own" | undefined;
    tickets?: "issues" | "jira" | "linear" | "git" | undefined;
    signIn?: "password" | "sso" | undefined;
    backups?: "local" | "s3" | undefined;
    planned?: boolean | undefined;
    skipped: OnboardingStep[];
    step?: OnboardingStep | undefined;
  };
  finishedAt: string | null;
}

export type OnboardingStep =
  "welcome" | "code" | "models" | "autonomy" | "team" | "sign-in" | "backups" | "project" | "ready";

/** What nightmill knows of newer releases, for administrators. */
export interface UpdatesView {
  /** `false`: `updates.check` is off. */
  enabled: boolean;
  /** This server's version; `dev` for a build that is not a release. */
  current: string;
  latest: { version: string; url: string; publishedAt: string | null } | null;
  /** A newer release than this server. */
  available: boolean;
  checkedAt: string | null;
  /** Why the last check failed, if it did. */
  error: string | null;
  /** Installed with the Helm chart, so updated with `helm upgrade`. */
  kubernetes: boolean;
}

export interface BackupsView {
  tracked: boolean;
  backups: BackupView[];
  /** Where it runs, if on Kubernetes: the commands differ from Compose. */
  kubernetes?: { namespace: string; release: string; deployment: string } | undefined;
  /** Copies elsewhere, if set up. */
  copies?: CopiesView | undefined;
  /** Whether copies can be set up here; not where nightmill.yaml sets them, or locks the settings. */
  copiesChangeable: boolean;
  /** How they are set up, without the key: to change it. */
  copiesSettings?:
    | {
        /** One of `s3`, `azure` and `webdav`. */
        s3?:
          | {
              endpoint: string;
              region: string;
              bucket: string;
              prefix: string;
              pathStyle: boolean;
            }
          | undefined;
        azure?:
          | {
              account?: string | undefined;
              endpoint?: string | undefined;
              container: string;
              prefix: string;
            }
          | undefined;
        webdav?: { url: string; user: string } | undefined;
        keep: number;
      }
    | undefined;
}

/** One of the kinds of storage, as backups and recordings name it; without its secrets. */
export type StorageSettingsView = Omit<NonNullable<BackupsView["copiesSettings"]>, "keep">;

/** What test suites recorded, kept now. */
export interface RecordingsSummary {
  /** Where, if not in the git copies on this server. */
  where?: string | undefined;
  runs: number;
  files: number;
  bytes: number;
}

/** Where test recordings are kept, and how long. */
export interface RecordingsSetupView extends Partial<RecordingsSummary> {
  settings: StorageSettingsView & { keepDays: number };
  /** Not where nightmill.yaml sets them, or locks the settings. */
  changeable: boolean;
}

/** The organization's policies. */
/** What the policies give: all projects, or those of one project group. */
/** A flow of the library: its published versions, and the draft of the next. */
export interface LibraryFlowView {
  name: string;
  title: string | null;
  description: string | null;
  versions: FlowVersionView[];
  draft: Omit<FlowVersionView, "version"> | null;
  /** The stage pack it comes from: it is changed there, not here. */
  pack: string | null;
}

export interface FlowVersionView {
  version: number;
  stages: Record<string, unknown>;
  edges: unknown[] | null;
  /** Who wrote it, and when. */
  author: string | null;
  at: string | null;
}

/** `POST /policies/flows/check`: a flow as projects would take it. */
export interface FlowCheckView {
  /** What is wrong with it, by where in its `stages` or `edges`; empty if nothing. */
  problems: { path: string; message: string }[];
  /** How it runs; null if it cannot be read that far. */
  picture: FlowPicture | null;
}

export type {
  FlowPicture,
  PictureEdge,
  PictureNode,
  PictureStage,
} from "@nightmill/core";

export interface PoliciesContentView {
  principles: { name: string; text: string; required: boolean }[];
  skills: { name: string; description: string; text: string; required: boolean }[];
  /** MCP servers its projects may name. */
  mcp: string[];
  /** Private package registries its projects' runs may read. */
  registries: string[];
  /** The library of stages, as `factory.yaml` writes them; projects use them as `uses: org://<name>`. */
  stages: {
    name: string;
    stage: Record<string, unknown>;
    /** The version it is now: projects pin one as `uses: org://<name>@<version>`. */
    version: number;
    /** The stage pack it comes from: it is changed there, not here. */
    pack: string | null;
    /** The earlier versions, the last one first. */
    earlier: {
      version: number;
      stage: Record<string, unknown>;
      replacedBy: string | null;
      replacedAt: string | null;
    }[];
  }[];
  /** The organization's flows: projects take them as `flows: { default: org://<name> }`. */
  flows: LibraryFlowView[];
  /** Which flows its projects may take; null: as the level above, or any. */
  flowPolicy: {
    mode: "open" | "choose" | "enforced";
    offer: string[];
    flow?: string | undefined;
    rules: { labels: string[]; flow: string }[];
  } | null;
  /** What none of its projects can go below. */
  minimum: {
    gate: "auto" | "review";
    autoApprove: "none" | "low" | "medium";
    autoMerge: boolean;
    /** nightmill's built-in stages every pipeline has, by name. */
    stages: string[];
    /** Stages of the library every pipeline has, by name. */
    library: string[];
    /** Checks every pipeline runs, by name. */
    suites: Record<
      string,
      { description?: string | undefined; command: string; network: string[] }
    >;
    /** The only network profiles projects may use; left out: any. */
    networks?: string[] | undefined;
    /** Stages choose only their agent: the agent's model counts, not one of the stage's own. */
    fixedAgents: boolean;
  };
  /** Model aliases its projects get, and which models they may use (empty: any). */
  models: ModelRulesView;
  /**
   * Runs at once, at most (for all projects: each project's; for a group: all
   * of its projects' together), and whose runs a free runner takes first.
   */
  runs: RunRulesView;
  /** The cost limit per ticket and the factor of unusual costs; see `CostRulesView`. */
  costs: CostRulesView;
  /** When nightmill tightens a project's autonomy by itself; see `AutonomyRulesView`. */
  autonomy: AutonomyRulesView;
}

/**
 * Of a project's last `window` merged tickets: more than `failureRate` failed
 * after the merge, or more than `reworkRate` were sent back at a gate, and
 * nightmill tightens its autonomy. Left out: as the level above; `null`: never.
 */
export interface AutonomyRulesView {
  failureRate?: number | null | undefined;
  reworkRate?: number | null | undefined;
  window?: number | undefined;
}

/**
 * Left out: as the level above (groups, then the policies, then the
 * defaults); `null`: none at this level.
 */
export interface CostRulesView {
  /** What a ticket may cost, in US dollars, before a person has to let it go on. */
  ticketUsd?: number | null | undefined;
  /** A ticket or day that costs this many times its usual tells the channels for `budget`. */
  unusual?: number | null | undefined;
}

/** What may be spent, in US dollars per UTC day and month, and the alerts in percent. */
export interface BudgetView {
  dayUsd?: number | undefined;
  monthUsd?: number | undefined;
  alerts: number[];
}

/** A budget above projects, of a group or of all projects, and how much of it is used. */
export interface SharedBudgetView {
  /** `group <name>` or `all projects`. */
  scope: string;
  budgets: BudgetStatus[];
}

/** How projects deliver over the weeks: all of them, each project group, each project. */
export interface DeliveryView {
  scopes: { kind: "all" | "group" | "project"; name: string; weeks: DeliveryWeek[] }[];
}

export interface RunRulesView {
  max?: number | undefined;
  priority?: "high" | "normal" | "low" | undefined;
}

export interface ModelRulesView {
  aliases: Record<string, string>;
  allowed: string[];
  /** By model: those to go on with, in order, when its provider fails. */
  fallbacks?: Record<string, string[]>;
}

/** What all projects get, at the top, and what each project group gives. */
/** A stage pack, as the server read it when it started. */
export interface PackView {
  name: string;
  repository: string;
  ref: string;
  scm: string | null;
  /** The commit its ref named; null until it was read. */
  commit: string | null;
  /** Its stages and flows, as projects name them after `org://`. */
  stages: string[];
  flows: string[];
  /** Why it could not be read; null if it was. */
  problem: string | null;
}

/** What a stage pack at another ref changes in the library. */
export interface PackPreviewView {
  commit: string;
  changes: {
    kind: "stage" | "flow";
    name: string;
    change: "added" | "removed" | "changed";
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }[];
}

export interface PoliciesView extends PoliciesContentView {
  /** What all projects together may spend. */
  budget: BudgetView | null;
  /** The stage packs: their stages and flows are in the library as `<pack>/<name>`. */
  packs: PackView[];
  /** Registries, or paths in them, whose images group maintainers may run as checks. */
  checkRegistries: string[];
  groups: (PoliciesContentView & {
    name: string;
    description: string | null;
    projects: string[];
    /** Who may change its flows, library stages and flow policy besides administrators. */
    maintainers: string[];
    /** What all of its projects together may spend. */
    budget: BudgetView | null;
  })[];
  /** The groups the reader maintains: it may change their flows, library stages and flow policy. */
  maintains: string[];
  /** The slugs of all projects, to put into groups. */
  projects: string[];
  /** Projects with a limit of runs or a priority of their own, by slug. */
  projectRuns: Record<string, RunRulesView>;
  /** Projects with cost rules of their own, by slug. */
  projectCosts: Record<string, CostRulesView>;
  /** What applies where no level sets a cost rule. */
  costDefaults: { ticketUsd: number; unusual: number };
  /** When autonomy is tightened where nothing sets it. */
  autonomyDefaults: { failureRate: number; reworkRate: number; window: number };
  /** Projects with models of their own, by slug. */
  projectModels: Record<string, ModelRulesView>;
  /** What the minimum gates change, in the projects of the reader's organizations that they change. */
  limited: { project: string; notes: string[] }[];
  /** nightmill's built-in stages, which the minimum can require. */
  /** nightmill's stages: an agent reviews one concern, or an image of nightmill's checks. */
  builtinStages: { name: string; title: string; description: string; kind: "review" | "check" }[];
  /**
   * nightmill's flows, which projects take as `nightmill://<name>`: their latest
   * version, whose agent stages say `$agent` for the agent that does the work.
   */
  builtinFlows: {
    name: string;
    title: string;
    description: string;
    version: number;
    stages: Record<string, unknown>;
    edges: string[] | null;
    /** How it runs for projects, with the agent that does the work; null if it cannot be drawn. */
    picture: FlowPicture | null;
  }[];
  /** Projects let off one of the rules, those that ended included. */
  exceptions: PolicyExceptionView[];
  /** Whether it can be changed here; not where nightmill.yaml sets it, or locks the settings. */
  changeable: boolean;
}

export interface NewPasswordView {
  password: string;
}

/** An API token that can still be used; never the token itself. */
export interface ApiTokenView {
  id: string;
  name: string;
  /** `audit`: reads the audit log and nothing else, such as for a SIEM. */
  role: Role | "audit";
  /** E-mail address of the administrator who made it. */
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

/** One of your own tokens, such as of a command line you signed in; never the token itself. */
export interface PersonalTokenView {
  id: string;
  /** Such as `cli-ada-laptop`. */
  name: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

/** A token just made: the only time it is shown. */
export interface NewApiTokenView extends ApiTokenView {
  token: string;
}

/** What a model costs, in US dollars per million tokens. */
export interface ModelPriceView {
  input: number;
  output: number;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
  cacheWriteLong?: number | undefined;
}

/** `GET /prices`: what models cost, and which price counts for those in use. */
export interface PricesView {
  /** Set by the administrators: by model, for all that begin so (`ollama/*`), or `*\/*` for the default. */
  set: Record<string, ModelPriceView>;
  /** List prices, by the model's name without its provider. */
  list: (ModelPriceView & { model: string; source: string })[];
  /** For models without any other price: kept high, so that budgets stop in time. */
  default: ModelPriceView & { source: string };
  /** The models projects use, or runs used in the last 90 days, with the price that counts. */
  used: {
    model: string;
    projects: string[];
    runs: number;
    price: ModelPriceView;
    /** set, pattern, list or default: a default price makes the cost an estimate. */
    source: "set" | "pattern" | "list" | "default";
    from: string;
  }[];
  /** Whether administrators can change them here: not if nightmill.yaml sets `prices`. */
  changeable: boolean;
}

/** A company's coding agent, as Agents shows it. */
export interface AgentView {
  name: string;
  plugin: string;
  /** A custom agent: its image, the command that starts it and the providers it speaks; null for nightmill's own. */
  custom: { image: string; command: string[]; providers: string[] } | null;
  credential: "api-key" | "oauth" | null;
  maxBudgetUsd: number | null;
  otherModels: string | null;
  /** The model of its stages that name none, or null for the project's `default`. */
  model: string | null;
  /** How many of its runs go on at once, in all projects together, or null for no limit. */
  maxRuns: number | null;
  /** What it is for and how it works, in Markdown, before each stage's prompt; null for none. */
  instructions: string | null;
  /** MCP servers of the policies it always has, beside the stage's. */
  mcp: string[];
  /** Skills of the policies it always has, beside the project's. */
  skills: string[];
  settings: string[];
  projects: string[];
}

/** Agents → Registries: where agents' images come from, and their logins (never the passwords). */
export interface RegistriesView {
  images: { registry: string; username: string; agents: string[] }[];
  /** The egress proxy's package registries; null where there is no proxy, or it cannot be reached. */
  packages: {
    /** The proxy's public key to seal credentials for; null if it has none. */
    sealingKey: string | null;
    /** Whether the web interface may set them up. */
    changeable: boolean;
    registries: {
      name: string;
      /** `file`: the proxy's config file sets it; `web`: set up here. */
      source: "file" | "web";
      url?: string;
      credential?: "none" | "bearer" | "basic" | { header: string };
      /** Who may read it: `every project`, `group <name>`, or project slugs. */
      grantedTo: string[];
    }[];
  } | null;
  /** Why `packages` is null, if the proxy could not be asked. */
  packageProblem?: string;
  /** The runner's public key to seal logins for; null if it has none. */
  sealingKey: string | null;
  changeable: boolean;
  source: "file" | "store" | "default";
}

export interface AgentsView {
  agents: AgentView[];
  plugins: string[];
  /** Plugins whose image the deployment has not built: setup.sh builds it once an agent uses it. */
  missingImages: string[];
  /** The harness version in each plugin's image, as this release of nightmill pins it. */
  versions: Record<string, string>;
  changeable: boolean;
  source: "file" | "store" | "default";
}

/** `GET /stops`: an emergency stop that is set. */
export interface StopView {
  scope: "instance" | "group" | "project";
  /** The project group's or project's name; empty for the instance. */
  name: string;
  reason: string;
  by: string;
  at: string;
}

/** `GET /notifications`: a place nightmill tells when a ticket waits for a person. */
export interface NotificationChannelView {
  name: string;
  kind: "slack" | "teams" | "webhook";
  /** Only these projects; empty: all. */
  projects: string[];
  events: ("gate" | "question" | "blocked" | "budget" | "autonomy")[];
}

/** A project let off one of the policies' rules, until the end of `expires` (UTC). */
export interface PolicyExceptionView {
  project: string;
  /** `principle:<name>`, `skill:<name>`, `stage:<name>`, `check:<name>`, `network:<profile>`, `gate`, `autoApprove` or `autoMerge`. */
  rule: string;
  reason: string;
  owner: string;
  /** `YYYY-MM-DD`: its last day. */
  expires: string;
  /** False once it ended: the rule counts again. */
  active: boolean;
}

/** `GET /compliance`: a project against the policies' rules. */
export interface ComplianceView {
  project: string;
  groups: string[];
  /** Why its `factory.yaml` cannot be used as it is; null if it meets the rules. */
  problem: string | null;
  /** What the policies change in it. */
  notes: string[];
  exceptions: PolicyExceptionView[];
}

/**
 * With `?preview=true` on a change of the policies: a project it would
 * change, as it is now and as it would be. Nothing is stored then.
 */
export interface PoliciesPreviewView {
  project: string;
  /** `problem`: why its `factory.yaml` could not be used; null if it can. `notes`: what the policies change in it. */
  before: { problem: string | null; notes: string[] };
  after: { problem: string | null; notes: string[] };
}

export type { DeliveryWeek };

/** `GET /push`: push messages to the person's browsers and phones. */
export interface PushView {
  /** The server's key to subscribe with; null when push messages are off. */
  publicKey: string | null;
  subscriptions: { id: string; label: string; createdAt: string; lastSentAt: string | null }[];
}

/** A ticket the person put aside in Needs you: while it waits as it did `since`, until `until`. */
export interface SnoozeView {
  ticketId: string;
  since: string;
  until: string;
}
