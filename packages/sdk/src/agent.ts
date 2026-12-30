/**
 * Agent runtimes: adapters for coding CLIs such as Claude Code or OpenCode.
 *
 * An adapter does not run anything itself. It describes how to start the CLI
 * headless inside a sandbox, and it reads the CLI's output stream. The runner
 * executes the invocation; the control plane collects the events for audit,
 * cost tracking and replay.
 */
import type { ReviewComment } from "./scm.js";

/** A file the runner writes into the sandbox before the run starts. */
export interface SandboxFile {
  /** Absolute path inside the sandbox. */
  path: string;
  content: string;
}

/** A principle of the organization's policies. */
export interface OrganizationPrinciple {
  name: string;
  text: string;
}

/** A skill of the organization's policies. */
export interface OrganizationSkill {
  name: string;
  /** When to use it. */
  description: string;
  /** The instructions, in Markdown. */
  text: string;
}

/** An MCP server, always reached through the factory's MCP proxy. */
export interface McpServerRef {
  name: string;
  url: string;
}

/** Everything an agent needs for one run of a stage. */
export interface AgentTask {
  runId: string;
  stage: string;
  /** `<provider>/<model>`, as resolved from `factory.yaml`. */
  model: string;
  /** Base URL of the model endpoint, which is the egress proxy, never the provider. */
  modelEndpoint: string;
  /** Instructions for the run, assembled from the stage prompt and the ticket. */
  prompt: string;
  /**
   * What the agent is for and how it works, as the organization defines the
   * agent: it reads them before the stage's prompt, which adds to them.
   */
  instructions?: string;
  /** The run only looks and answers, such as a review. What it changes is thrown away. */
  readOnly?: true;
  /** Principles as paths inside the workspace. */
  principles: string[];
  /**
   * The organization's principles, by name, which are not in the repository:
   * the plugin puts them in the sandbox, as files in the home directory, and
   * tells the agent to follow them like the others.
   */
  organizationPrinciples: OrganizationPrinciple[];
  /**
   * The organization's skills the agent may use: the plugin installs them as
   * the agent CLI's skills, or the like, where the agent finds them by their
   * description.
   */
  organizationSkills: OrganizationSkill[];
  /** Review comments to address, when the stage runs again after "changes requested". */
  feedback: ReviewComment[];
  mcpServers: McpServerRef[];
  /** Absolute path of the git working copy inside the sandbox. */
  workspace: string;
  /**
   * The project's other repositories, to read: each is a tag in the working
   * copy's git, at the head of its default branch.
   */
  repositories?: RelatedRepository[];
}

export interface RelatedRepository {
  /** Its name in the project's settings, such as `api`. */
  name: string;
  /** Where it is, such as `github.com/acme/api`. */
  repository: string;
  /** The tag in the working copy, such as `nightmill/repos/api`. */
  tag: string;
  /**
   * The run may change it: on the branch `nightmill/write/<name>`, which
   * becomes a pull request there, merged together with this one.
   */
  write?: boolean;
  /**
   * The tag where the ticket's work there starts, if it changed this
   * repository: `tag` is then that work, for a run that looks at it.
   */
  base?: string;
}

export interface AgentInvocation {
  /** Container image with the CLI, pinned by digest. */
  image: string;
  command: string[];
  /** Environment for the CLI. Never credentials: see `checkRunSpec`. */
  env: Record<string, string>;
  files: SandboxFile[];
  /** Hosts the CLI itself needs besides the model endpoint. Usually none. */
  egress: string[];
}

export type AgentEvent =
  | { type: "message"; text: string }
  | { type: "tool"; name: string; input: unknown }
  | {
      type: "usage";
      model: string;
      /** Input tokens not read from or written to the prompt cache. */
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      /** When the CLI reports cost itself. */
      costMicroUsd?: number;
    }
  | { type: "result"; outcome: "succeeded" | "failed"; summary: string }
  | { type: "log"; text: string };

export interface AgentRuntime {
  /** Image with the CLI, pinned by digest. Commands of a project run in it as well. */
  readonly image: string;
  invocation(task: AgentTask): AgentInvocation;
  /**
   * Whether it can run this `<provider>/<model>`. Without it, any: nightmill
   * then gives every model to it.
   */
  supports?(model: string): boolean;
  /**
   * Reads one line of the CLI's standard output. A line may carry several
   * events, or none.
   */
  parseLine(line: string): AgentEvent[];
}
