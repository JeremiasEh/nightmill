import type { AgentRuntime } from "@nightmill/sdk";

/**
 * An agent of `nightmill.yaml`: its runtime, and the one for the models that
 * runtime cannot run, such as OpenCode beside Claude Code.
 */
export interface ConfiguredAgent {
  name: string;
  plugin: string;
  /** Unset if it could not be made, such as without its image: see `problem`. */
  runtime?: AgentRuntime;
  /** Why its runtime could not be made; its runs are refused with it. */
  problem?: string;
  other?:
    | { plugin: string; runtime: AgentRuntime }
    /** Configured, but it could not be made, such as without its image. */
    | { plugin: string; problem: string };
}

const can = (runtime: AgentRuntime, model: string) => runtime.supports?.(model) ?? true;

/** The runtime that runs `model`; throws, saying what to change, if none can. */
export function runtimeFor(agent: ConfiguredAgent, model: string | undefined): AgentRuntime {
  if (agent.runtime === undefined) {
    throw new Error(
      `the agent \`${agent.name}\` runs with ${agent.plugin}, which is not available: ${agent.problem ?? "unknown"}`,
    );
  }
  if (model === undefined || can(agent.runtime, model)) return agent.runtime;
  const { other } = agent;
  if (other !== undefined && "runtime" in other && can(other.runtime, model)) return other.runtime;
  if (other !== undefined && "problem" in other) {
    throw new Error(
      `the agent \`${agent.name}\` runs ${model} with ${other.plugin}, which is not available: ${other.problem}`,
    );
  }
  throw new Error(
    `the agent \`${agent.name}\` runs with ${agent.plugin}, which cannot run ${model}` +
      (other === undefined
        ? `: let it run other models with OpenCode under Agents, or give it \`otherModels: { plugin: opencode }\``
        : `, nor can ${other.plugin}`),
  );
}

/** Which plugin runs `model`, for showing; undefined if none can. */
export function pluginFor(agent: ConfiguredAgent, model: string): string | undefined {
  try {
    const runtime = runtimeFor(agent, model);
    return runtime === agent.runtime ? agent.plugin : agent.other?.plugin;
  } catch {
    return undefined;
  }
}
