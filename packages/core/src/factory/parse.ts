import { isMap, isNode, isScalar, isSeq, LineCounter, type Node, parseDocument } from "yaml";
import type { z } from "zod";
import { type FactoryConfig, type FactoryDefaults, normalizeFactory } from "./config.js";
import { applyModelLimits } from "./model-limits.js";
import { FactoryInput } from "./schema.js";

export interface FactoryError {
  /** Dotted path of the offending field, e.g. `stages.architecture.gate`. Empty for the whole file. */
  path: string;
  message: string;
  /** 1-based position in the file, where it could be determined. */
  line?: number;
  column?: number;
}

export type FactoryResult =
  { ok: true; config: FactoryConfig } | { ok: false; errors: FactoryError[] };

/** Formats an error as `file:line:column path: message`, like compilers do. */
export function formatFactoryError(error: FactoryError, file = "factory.yaml"): string {
  const position = error.line === undefined ? file : `${file}:${error.line}:${error.column ?? 1}`;
  return error.path
    ? `${position} ${error.path}: ${error.message}`
    : `${position} ${error.message}`;
}

/**
 * Parses and validates the text of a `factory.yaml`. Never throws for invalid input.
 *
 * Validation runs in two passes: first the structure (types, known fields,
 * allowed values), then the rules across fields (model aliases, gates,
 * approvers). The second pass only runs once the structure is valid, so a
 * file with typos may show more errors after those are fixed.
 */
export function parseFactoryYaml(text: string, defaults?: FactoryDefaults): FactoryResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false, uniqueKeys: true });
  const at = (offset: number | undefined) => {
    if (offset === undefined) return {};
    const { line, col } = lineCounter.linePos(offset);
    return { line, column: col };
  };

  if (doc.errors.length > 0) {
    return {
      ok: false,
      errors: doc.errors.map((e) => ({
        path: "",
        message: e.message.split("\n")[0] ?? e.message,
        ...at(e.pos[0]),
      })),
    };
  }

  const raw: unknown = doc.toJS() ?? {};
  if (defaults?.minimum?.fixedAgents) {
    const fixed = ownModels(raw).map((path) => ({
      path: path.join("."),
      message:
        path[0] === "models"
          ? "your organization sets the models: its agents' and its aliases, under Admin → Library → Models; leave `models` out"
          : "your organization sets the model through the agent: leave `model` out, or choose another agent",
      ...at(locate(doc.contents, path, "key")),
    }));
    if (fixed.length > 0) return { ok: false, errors: fixed };
  }
  const input = withAgentModels(withCompanyModels(raw, defaults?.models), defaults?.agentModels);
  const result = FactoryInput.safeParse(input);
  if (result.success) {
    const config = normalizeFactory(result.data, defaults);
    if (defaults?.modelLimits === undefined) return { ok: true, config };
    const limited = applyModelLimits(config, defaults.modelLimits);
    if (limited.ok) return limited;
    return { ok: false, errors: limited.errors };
  }

  const errors = result.error.issues.flatMap((issue) => toErrors(issue, doc.contents, at));
  return { ok: false, errors: errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) };
}

/** The company's aliases under the project's own: those of the project come first. */
function withCompanyModels(input: unknown, models: Readonly<Record<string, string>> | undefined) {
  if (models === undefined || Object.keys(models).length === 0) return input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const own = (input as { models?: unknown }).models;
  if (own !== undefined && (typeof own !== "object" || own === null || Array.isArray(own))) {
    return input; // the schema says what is wrong with it
  }
  return { ...input, models: { ...models, ...(own as object | undefined) } };
}

/**
 * A stage, task or agent review that names an agent but no model gets the
 * agent's model, as if the file said it: aliases and the models the project
 * may use then apply to it as to any.
 */
function withAgentModels(input: unknown, models: Readonly<Record<string, string>> | undefined) {
  if (models === undefined || Object.keys(models).length === 0) return input;
  if (!isObject(input)) return input;
  const modelOf = (agent: unknown) =>
    typeof agent === "string" && Object.hasOwn(models, agent) ? models[agent] : undefined;
  const withModel = (stage: unknown): unknown => {
    if (!isObject(stage)) return stage;
    const own = stage.model === undefined ? modelOf(stage.agent) : undefined;
    const next: Record<string, unknown> = own === undefined ? stage : { ...stage, model: own };
    const review = next.agentReview;
    // A review by another agent takes that agent's model; by the same one, the stage's.
    if (isObject(review) && review.model === undefined && review.agent !== next.agent) {
      const theirs = modelOf(review.agent);
      if (theirs !== undefined) next.agentReview = { ...review, model: theirs };
    }
    return next;
  };
  const each = (section: unknown) =>
    isObject(section)
      ? Object.fromEntries(Object.entries(section).map(([name, stage]) => [name, withModel(stage)]))
      : section;
  return {
    ...input,
    ...(input.stages !== undefined && { stages: each(input.stages) }),
    ...(input.tasks !== undefined && { tasks: each(input.tasks) }),
  };
}

/**
 * Where stages, tasks, their agent reviews and the risk rating name a model of
 * their own, and the project's own aliases, which would change what `default`
 * or an agent's alias means.
 */
function ownModels(input: unknown): PathKey[][] {
  if (!isObject(input)) return [];
  const aliases = input.models !== undefined ? [["models"]] : [];
  const risk = input.risk;
  const rater =
    isObject(risk) && isObject(risk.assess) && risk.assess.model !== undefined
      ? [["risk", "assess", "model"]]
      : [];
  return [
    ...aliases,
    ...rater,
    ...(["stages", "tasks"] as const).flatMap((section) => {
      const stages = input[section];
      if (!isObject(stages)) return [];
      return Object.entries(stages).flatMap(([name, stage]): PathKey[][] => {
        if (!isObject(stage)) return [];
        const review = stage.agentReview;
        return [
          ...(stage.model !== undefined ? [[section, name, "model"]] : []),
          ...(isObject(review) && review.model !== undefined
            ? [[section, name, "agentReview", "model"]]
            : []),
        ];
      });
    }),
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Position = (offset: number | undefined) => { line?: number; column?: number };
type PathKey = string | number;

function toErrors(issue: z.core.$ZodIssue, root: Node | null, at: Position): FactoryError[] {
  const path = issue.path.filter((p): p is PathKey => typeof p !== "symbol");
  // One error per unknown key, pointing at the key itself.
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      path: [...path, key].join("."),
      message: "unknown field",
      ...at(locate(root, [...path, key], "key")),
    }));
  }
  // An invalid key in a record (e.g. a stage name): point at the key and say why.
  if (issue.code === "invalid_key") {
    const reason = issue.issues[0]?.message ?? issue.message;
    return [
      {
        path: path.join("."),
        message: `invalid name \`${String(path.at(-1))}\`: ${reason}`,
        ...at(locate(root, path, "key")),
      },
    ];
  }
  return [{ path: path.join("."), message: issue.message, ...at(locate(root, path, "value")) }];
}

/**
 * Finds the offset of the node at `path`. If the path does not exist (a
 * missing field), falls back to the closest existing parent.
 */
function locate(root: Node | null, path: PathKey[], target: "key" | "value"): number | undefined {
  let node: unknown = root;
  let offset = root?.range?.[0];
  for (const [i, segment] of path.entries()) {
    let key: unknown = null;
    let value: unknown;
    if (isMap(node)) {
      const pair = node.items.find(
        (item) => isScalar(item.key) && String(item.key.value) === String(segment),
      );
      if (!pair) break;
      key = pair.key;
      value = pair.value;
    } else if (isSeq(node)) {
      value = node.items[Number(segment)];
      if (value === undefined) break;
    } else {
      break;
    }
    const keyOffset = isScalar(key) ? key.range?.[0] : undefined;
    const valueOffset = isNode(value) ? value.range?.[0] : undefined;
    const isLast = i === path.length - 1;
    offset =
      isLast && target === "key" ? (keyOffset ?? offset) : (valueOffset ?? keyOffset ?? offset);
    node = value;
  }
  return offset;
}
