/**
 * The validated, normalized form of `factory.yaml` that the rest of nightmill
 * works with: stages as an ordered list with an explicit kind, defaults
 * applied, and model aliases resolved to `<provider>/<model>`.
 */
import type { z } from "zod";
import type { GateMode } from "../domain.js";
import type { FactoryInput } from "./schema.js";

/** Applies when a stage or environment does not set `gate`: a human looks before anything continues. */
export const DEFAULT_GATE: GateMode = "review";

export interface Gate {
  mode: GateMode;
  /** Who may decide. Empty means: anyone allowed by the project's policies. Always empty for `auto`. */
  approvers: string[];
}

interface StageBase {
  name: string;
  description?: string;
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
}

export interface TestStage extends StageBase {
  kind: "tests";
  suites: string[];
}

/** Deploys to environments in order. The stage's own gate is unused; each environment has one. */
export interface DeployStage extends Omit<StageBase, "gate"> {
  kind: "deploy";
  environments: { name: string; gate: Gate }[];
}

/** A human does the stage; nightmill records it. */
export interface ManualStage extends StageBase {
  kind: "manual";
}

export type Stage = AgentStage | TestStage | DeployStage | ManualStage;

export interface FactoryConfig {
  version: 1;
  extends?: string;
  models: Record<string, string>;
  /** The image agents work in, if the project defines one. */
  sandbox?: { dockerfile: string; network: string[] };
  /** In pipeline order. */
  stages: Stage[];
  principles: string[];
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
    network: list(stage.network),
    settings: stage.with ?? {},
  };

  if (stage.environments !== undefined) {
    return {
      ...base,
      kind: "deploy",
      environments: Object.entries(stage.environments).map(([envName, env]) => ({
        name: envName,
        gate: gate(env.gate, env.approvers),
      })),
    };
  }

  const withGate = { ...base, gate: gate(stage.gate, stage.approvers) };
  if (stage.agent !== undefined) {
    const ref = stage.model ?? "default";
    const model = ref.includes("/") ? ref : input.models?.[ref];
    if (model === undefined) throw new Error(`unresolved model alias "${ref}" (validate first)`);
    return {
      ...withGate,
      kind: "agent",
      agent: stage.agent,
      model,
      ...optional("prompt", stage.prompt),
      mcp: stage.mcp ?? [],
    };
  }
  if (stage.suites !== undefined) return { ...withGate, kind: "tests", suites: stage.suites };
  return { ...withGate, kind: "manual" };
}

/** Turns input that passed `FactoryInput` validation into a `FactoryConfig`. */
export function normalizeFactory(input: ValidInput): FactoryConfig {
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
    stages: Object.entries(input.stages).map(([name, stage]) => normalizeStage(input, name, stage)),
    principles: input.principles ?? [],
  };
}
