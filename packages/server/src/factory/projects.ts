import type { FactoryConfig, RiskRules } from "@nightmill/core";
import type {
  AgentRuntime,
  OrganizationPrinciple,
  OrganizationSkill,
  RepoRef,
  ScmHost,
  Tracker,
} from "@nightmill/sdk";
import type { Budget, SharedBudget } from "./budget.js";
import type { Offer } from "./resolve.js";

/** A project with everything resolved that the factory needs to work on it. */
export interface Project {
  id: string;
  orgId: string;
  /** Its short name, as in `nightmill.yaml`. */
  slug: string;
  /** The project groups it is in, under the policies. */
  groups?: string[];
  config: FactoryConfig;
  repo: RepoRef;
  scm: ScmHost;
  /** The code host's name in the settings, as webhooks name it. */
  scmName?: string;
  /** Its other repositories, which its agents read; with `write`, change too. */
  related?: { name: string; repo: RepoRef; scm: ScmHost; write?: true }[];
  /** Repositories no agent gets: only test suites and deploy steps, at `.git/repos/<name>`. */
  hidden?: { name: string; repo: RepoRef; scm: ScmHost }[];
  tracker: Tracker;
  /** Name of the tracker plugin, as stored with the tickets. */
  trackerName: string;
  /**
   * Who answers the tracker's requests, as far as their limits go: the code
   * host's name for its issues, else the plugin with its address and account.
   */
  trackerHost?: string;
  /** The tracker is the SCM host's issues: their changes come with its webhooks. */
  trackerHooked?: boolean;
  /** Hosts of each network profile a stage may name. */
  networks: Offer["networks"];
  /** Logins behind the `role:` and `group:` principals a gate may name. */
  approvers: Offer["approvers"];
  /** Without one, nothing limits what the project spends. */
  budget?: Budget;
  /** The image commands run in, or the one the project's sandbox builds on. */
  image: string;
  /** The organization's principles its agents follow, besides those in the repository. */
  organizationPrinciples: OrganizationPrinciple[];
  /** The organization's skills its agents may use. */
  organizationSkills: OrganizationSkill[];
  /** The lists of models it may use, each of which a model has to be in; none: any. */
  modelLimits?: readonly (readonly string[])[];
  /** By model: those to go on with when its provider fails, in order. */
  modelFallbacks?: Readonly<Record<string, readonly string[]>>;
  /** Limits of runs at once its runs have to fit in: its own, and its groups'. */
  runLimits?: readonly { scope: string; max: number; projects: readonly string[] }[];
  /** How many runs each agent may have at once, in all projects together, by its name. */
  agentRunLimits?: Readonly<Record<string, number>>;
  /** What each agent always has, as the company defines it: by agent name. */
  agentProfiles?: Readonly<Record<string, AgentProfile>>;
  /** The budgets above it that its runs count against: its groups', and that of all projects. */
  sharedBudgets?: readonly SharedBudget[];
  /**
   * What a ticket may cost before a person has to let it go on, in micro-USD,
   * and the factor of unusual costs; null: none. Left out: no limit, no alerts.
   */
  costRules?: { ticketMicroUsd: number | null; unusual: number | null };
  /**
   * Private package registries its runs read through the egress proxy, those
   * that may use the network; empty: none.
   */
  registries?: readonly string[];
  /** When nightmill tightens its autonomy by itself. */
  autonomyRules?: { failureRate: number | null; reworkRate: number | null; window: number };
  /**
   * Set while its autonomy is tightened: `config` approves less by itself and
   * does not merge by itself; `ownRisk` is what its `factory.yaml` says.
   */
  tightened?: { since: string; reason: string; ownRisk: RiskRules };
  /** Whose runs a free runner takes first. Default `normal`. */
  priority?: "high" | "normal" | "low";
  /** The runtime of the agent a stage names, for the stage's model. */
  agent(name: string, model: string): AgentRuntime;
}

export interface Projects {
  get(projectId: string): Promise<Project>;
  list(): Promise<Project[]>;
}

/** What the company gives an agent in every run, beside what the stage gives it. */
export interface AgentProfile {
  /** Read before the stage's prompt. */
  instructions?: string;
  /** MCP servers, by name, beside the stage's. */
  mcp: readonly string[];
  /** Skills, beside the project's. */
  skills: readonly OrganizationSkill[];
}
