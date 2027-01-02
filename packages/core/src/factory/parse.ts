import { isMap, isNode, isScalar, isSeq, LineCounter, type Node, parseDocument } from "yaml";
import type { z } from "zod";
import { flowChecks } from "../flow/graph.js";
import { type FlowPicture, flowPicture } from "../flow/picture.js";
import {
  BUILTIN_FLOWS,
  type BuiltinFlow,
  type BuiltinFlowName,
  withFlowAgent,
} from "./builtin-flows.js";
import { changesCode } from "./builtin-stages.js";
import {
  type ExternalSystem,
  externalSystem,
  type FactoryConfig,
  type FactoryDefaults,
  type FlowPipeline,
  type FlowPolicy,
  type LibraryFlow,
  normalizeFactory,
} from "./config.js";
import { addLibraryStages, bypassedMinimum, missingLibraryStages } from "./minimum.js";
import { applyModelLimits } from "./model-limits.js";
import { FactoryInput, FLOW_REF, FlowDefinition, StageInput } from "./schema.js";

export interface FactoryError {
  /** Dotted path of the offending field, e.g. `stages.architecture.gate`. Empty for the whole file. */
  path: string;
  message: string;
  /** 1-based position in the file, where it could be determined. */
  line?: number;
  column?: number;
}

export type FactoryResult =
  | { ok: true; config: FactoryConfig }
  | {
      ok: false;
      errors: FactoryError[];
      /** The pipeline as far as it could be read, when only the flow its `edges` make is wrong. */
      config?: FactoryConfig;
    };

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
          ? "your organization sets the models: its agents' and its aliases, under Policies → Models; leave `models` out"
          : "your organization sets the model through the agent: leave `model` out, or choose another agent",
      ...at(locate(doc.contents, path, "key")),
    }));
    if (fixed.length > 0) return { ok: false, errors: fixed };
  }
  const checks = ownCheckStages(raw);
  if (checks.length > 0) {
    return {
      ok: false,
      errors: checks.map(({ path, message }) => ({
        path: path.join("."),
        message,
        ...at(locate(doc.contents, path, "value")),
      })),
    };
  }
  const policy = underFlowPolicy(raw, defaults?.flowPolicy);
  if (policy.errors.length > 0) {
    return {
      ok: false,
      errors: policy.errors.map(({ path, message }) => ({
        path: path.join("."),
        message,
        ...at(locate(doc.contents, path, "key")),
      })),
    };
  }
  const flows = withFlows(policy.input, defaults?.flows, defaults?.flowAgent);
  if (flows.errors.length > 0) {
    return {
      ok: false,
      errors: flows.errors.map(({ path, message }) => ({
        path: path.join("."),
        message,
        ...at(locate(doc.contents, path, "value")),
      })),
    };
  }
  // The pipeline of a flow of the organization's is checked as the project's own would be;
  // its errors say which flow, since they are not in the file.
  const inFlow = (ref: string | undefined, result: FactoryResult): FactoryResult =>
    result.ok || ref === undefined
      ? result
      : {
          ok: false,
          errors: result.errors.map((error) =>
            /^(stages|edges)(\.|$)/.test(error.path)
              ? {
                  path: "flows",
                  message: `${ref}: ${error.path}: ${error.message}`,
                  ...at(locate(doc.contents, ["flows"], "key")),
                }
              : error,
          ),
        };
  const main = inFlow(flows.mainRef, parseInput(flows.main, defaults, doc.contents, at));
  if (!main.ok) return main;
  const alternatives: Record<string, FlowPipeline> = {};
  for (const [ref, input] of flows.alternatives) {
    const other = inFlow(
      ref,
      parseInput(input, defaults, null, () => ({})),
    );
    if (!other.ok) return other;
    const { stages, edges, groups, flowRef } = other.config;
    alternatives[ref] = {
      stages,
      ...(edges && { edges }),
      ...(groups && { groups }),
      ...(flowRef && { flowRef }),
    };
  }
  const limited =
    policy.note === undefined ? main.config.limited : [...(main.config.limited ?? []), policy.note];
  const config = {
    ...main.config,
    ...(limited && { limited }),
    ...(flows.alternatives.size > 0 && { alternatives }),
  };
  return { ok: true, config };
}

/**
 * A `factory.yaml` under the organization's flow policy: with the flow it
 * enforces, or refused where it names a flow the organization does not
 * offer.
 */
function underFlowPolicy(
  input: unknown,
  policy: FlowPolicy | undefined,
): { input: unknown; errors: { path: PathKey[]; message: string }[]; note?: string } {
  if (policy === undefined || !isObject(input)) return { input, errors: [] };
  const flows = isObject(input.flows) ? input.flows : {};
  if (policy.mode === "enforced") {
    // The project names no flow: it may only say which agent does the work of nightmill's.
    const own = [
      ...(["stages", "edges"] as const)
        .filter((key) => input[key] !== undefined)
        .map((key) => [key]),
      ...Object.keys(flows)
        .filter((key) => key !== "agent")
        .map((key) => ["flows", key]),
    ];
    const message =
      "your organization sets the flow of this project's tickets (Policies → Flows): leave it out";
    if (own.length > 0) return { input, errors: own.map((path) => ({ path, message })) };
    const rules = (policy.rules ?? []).map(({ labels, flow }) => ({ when: { labels }, flow }));
    return {
      input: {
        ...input,
        flows: { ...flows, default: policy.flow, ...(rules.length > 0 && { rules }) },
      },
      errors: [],
      note: `flows: your organization sets the flow, ${policy.flow}${rules.length > 0 ? ", and others by labels" : ""}`,
    };
  }
  const offered = (ref: string) =>
    policy.offer.some(
      (offer) => offer === ref || (!offer.includes("@") && ref.replace(/@\d+$/, "") === offer),
    );
  const list = policy.offer.join(", ");
  const errors: { path: PathKey[]; message: string }[] = [];
  const check = (ref: unknown, path: PathKey[]) => {
    if (typeof ref !== "string" || offered(ref)) return;
    errors.push({
      path,
      message:
        ref === "own"
          ? `your organization offers flows to choose from, not stages of the project's own: ${list}`
          : `your organization does not offer ${ref}: choose one of ${list}`,
    });
  };
  check(flows.default ?? "own", flows.default === undefined ? ["stages"] : ["flows", "default"]);
  if (Array.isArray(flows.rules)) {
    for (const [index, rule] of flows.rules.entries()) {
      if (isObject(rule)) check(rule.flow, ["flows", "rules", index, "flow"]);
    }
  }
  return { input, errors, note: `flows: chosen among those your organization offers: ${list}` };
}

/**
 * Reads a `factory.yaml` as it passed YAML: with the organization's stages,
 * models and minimum, checked whole.
 */
function parseInput(
  raw: unknown,
  defaults: FactoryDefaults | undefined,
  root: Node | null,
  at: Position,
): FactoryResult {
  const library = fromLibrary(raw, defaults?.stages);
  if (library.errors.length > 0) {
    return {
      ok: false,
      errors: library.errors.map(({ path, message }) => ({
        path: path.join("."),
        message,
        ...at(locate(root, path, "value")),
      })),
    };
  }
  const input = withAgentModels(
    withCompanyModels(library.input, defaults?.models),
    defaults?.agentModels,
  );
  const result = FactoryInput.safeParse(input);
  if (result.success) {
    const normalized = normalizeFactory(result.data, defaults);
    // Where each stage of the library came from, for those who read the pipeline.
    const marked =
      library.origins.size === 0
        ? normalized
        : {
            ...normalized,
            stages: normalized.stages.map((stage) => {
              const from = library.origins.get(stage.name);
              return from === undefined ? stage : { ...stage, from };
            }),
          };
    // The stages of the library the organization requires, where the pipeline lacks them.
    const required = defaults?.minimum?.library ?? [];
    const missing = missingLibraryStages(marked, required);
    let config = marked;
    if (missing === undefined) {
      config = {
        ...marked,
        limited: [
          ...(marked.limited ?? []),
          `stages: no stage changes code, so ${required.map((name) => `\`org://${name}\``).join(", ")} is left out`,
        ],
      };
    } else if (missing.length > 0) {
      // Each is read as if the project wrote it, at the end and without edges; then it moves
      // to its place.
      const { edges: _, ...rest } = isObject(raw) ? raw : {};
      const code = marked.stages.findLast(changesCode)?.name;
      const entries = missing.map(({ library, name }) => [name, { uses: `org://${library}` }]);
      const stages = Object.fromEntries(
        Object.entries(isObject(rest.stages) ? rest.stages : {}).flatMap((entry) =>
          entry[0] === code ? [entry, ...entries] : [entry],
        ),
      );
      const minimum = { ...defaults?.minimum, library: [] };
      const alone = parseInput({ ...rest, stages }, { ...defaults, minimum }, null, () => ({}));
      if (!alone.ok) {
        return {
          ok: false,
          errors: alone.errors.map(({ path, message }) => ({
            path: "stages",
            message: `the organization requires ${missing.map(({ library }) => `org://${library}`).join(", ")}: ${path === "" ? "" : `${path}: `}${message}`,
            ...at(locate(root, ["stages"], "key")),
          })),
        };
      }
      const added = missing.flatMap(({ name }) =>
        alone.config.stages.filter((stage) => stage.name === name),
      );
      config = addLibraryStages(marked, added);
    }
    // The graph `edges` make is checked whole, as the flow it will be.
    if (config.edges !== undefined) {
      const problems = [
        ...flowChecks(config),
        ...(defaults?.minimum ? bypassedMinimum(config, defaults.minimum) : []),
      ];
      if (problems.length > 0) {
        return {
          ok: false,
          errors: problems.map((message) => ({
            path: "edges",
            message,
            ...at(locate(root, ["edges"], "key")),
          })),
          config,
        };
      }
    }
    if (defaults?.modelLimits === undefined) return { ok: true, config };
    const limited = applyModelLimits(config, defaults.modelLimits);
    if (limited.ok) return limited;
    return { ok: false, errors: limited.errors };
  }

  const errors = result.error.issues.flatMap((issue) => toErrors(issue, root, at));
  return { ok: false, errors: errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) };
}

/**
 * Checks a flow of the organization's on its own: its stages and edges as
 * `factory.yaml` writes them. What depends on a project, such as its suites,
 * is checked where a project uses it.
 */
export function checkLibraryFlow(value: unknown): FactoryError[] {
  const result = FlowDefinition.safeParse(value);
  return result.success
    ? []
    : result.error.issues.flatMap((issue) => toErrors(issue, null, () => ({})));
}

/**
 * Checks a flow as a project would get it: its stages and edges with the
 * organization's library, models and minimum, and the flow they make. The
 * picture shows it as it runs, also when only its graph is wrong; null if it
 * cannot be read that far.
 */
export function checkFlow(
  flow: { stages: unknown; edges?: unknown },
  defaults?: FactoryDefaults,
): { errors: FactoryError[]; picture: FlowPicture | null } {
  const shape = checkLibraryFlow(flow);
  if (shape.length > 0) return { errors: shape, picture: null };
  const { flowPolicy: _, ...rest } = defaults ?? {};
  // Without a default model of the organization's, each project names its own: one stands in.
  const { modelLimits, ...others } = rest;
  const options: FactoryDefaults =
    rest.models?.default === undefined
      ? { ...others, models: { ...rest.models, default: "project/default" } }
      : { ...others, ...(modelLimits !== undefined && { modelLimits }) };
  const result = parseInput({ version: 1, ...flow }, options, null, () => ({}));
  if (result.ok) return { errors: [], picture: flowPicture(result.config) };
  return {
    errors: result.errors,
    picture: result.config === undefined ? null : flowPicture(result.config),
  };
}

/**
 * Checks a stage of the organization's library on its own: its fields and
 * their values. What depends on the pipeline, such as the suites it names or
 * an agent stage before a review, is checked where a project uses it.
 */
/** Whom an `external` stage of the library asks, if it is one and has no mistakes. */
export function externalSystemOf(value: unknown): ExternalSystem | undefined {
  if (checkLibraryStage(value).length > 0) return undefined;
  const stage = StageInput.parse(value);
  if (stage.kind !== "external") return undefined;
  // What the whole file checks: whom it asks, and with which secret.
  const asks = [stage.url, stage.jira, stage.servicenow, stage.pipeline].filter(
    (each) => each !== undefined,
  );
  if (asks.length !== 1) return undefined;
  if (stage.pipeline === undefined && typeof stage.secret !== "string") return undefined;
  return externalSystem(stage as Parameters<typeof externalSystem>[0]);
}

export function checkLibraryStage(value: unknown): FactoryError[] {
  const result = StageInput.safeParse(value);
  const errors = result.success
    ? []
    : result.error.issues.flatMap((issue) => toErrors(issue, null, () => ({})));
  if (isObject(value) && typeof value.uses === "string" && value.uses.startsWith("org://")) {
    errors.push({ path: "uses", message: "a stage of the library cannot use another one" });
  }
  return errors;
}

/**
 * A `factory.yaml` with `flows`: the pipeline of its default flow in place of
 * its `stages` and `edges`, and that of each flow its rules name, each with
 * the rest of the file. The references say which version they are, so that
 * a ticket keeps the one it started with.
 */
function withFlows(
  input: unknown,
  library: Readonly<Record<string, LibraryFlow>> | undefined,
  flowAgent: string | undefined,
): {
  main: unknown;
  mainRef?: string;
  alternatives: Map<string, unknown>;
  errors: { path: PathKey[]; message: string }[];
} {
  const errors: { path: PathKey[]; message: string }[] = [];
  const alternatives = new Map<string, unknown>();
  if (!isObject(input) || !isObject(input.flows)) return { main: input, alternatives, errors };
  const { flows, ...rest } = input;
  // One of nightmill's flows, done by the project's agent.
  const builtin = (name: string, pinned: string | undefined, path: PathKey[]) => {
    const flow = Object.hasOwn(BUILTIN_FLOWS, name)
      ? (BUILTIN_FLOWS[name as BuiltinFlowName] as BuiltinFlow)
      : undefined;
    if (flow === undefined) {
      errors.push({
        path,
        message: `nightmill has no flow \`${name}\`: it has ${Object.keys(BUILTIN_FLOWS).join(", ")}`,
      });
      return undefined;
    }
    const version =
      pinned === undefined
        ? flow.versions.at(-1)
        : flow.versions.find((each) => each.version === Number(pinned));
    if (version === undefined) {
      errors.push({ path, message: `nightmill's flow \`${name}\` has no version ${pinned}` });
      return undefined;
    }
    const agent = typeof flows.agent === "string" ? flows.agent : flowAgent;
    if (agent === undefined) {
      errors.push({
        path: ["flows"],
        message: "name the agent that does the work of nightmill's flows: `flows.agent`",
      });
      return undefined;
    }
    return {
      ref: `nightmill://${name}@${version.version}`,
      stages: withFlowAgent(version.stages, agent),
      edges: version.edges,
    };
  };
  // A flow's pipeline, and its reference with the version it is.
  const resolve = (
    ref: unknown,
    path: PathKey[],
  ): { ref: string; stages: unknown; edges: unknown } | undefined => {
    if (typeof ref !== "string") return undefined; // the schema says what is wrong
    if (ref === "own") {
      if (rest.stages === undefined) {
        errors.push({ path, message: "`own` is the project's `stages`, and it has none" });
        return undefined;
      }
      return { ref, stages: rest.stages, edges: rest.edges };
    }
    const match = FLOW_REF.exec(ref);
    if (match === null) return undefined;
    const [, , scheme, name = "", pinned] = match;
    if (scheme === "nightmill") return builtin(name, pinned, path);
    if (library === undefined) {
      errors.push({ path, message: `your organization's flows are not known here` });
      return undefined;
    }
    const flow = library[name];
    if (flow === undefined) {
      errors.push({ path, message: `your organization has no flow \`${name}\`` });
      return undefined;
    }
    const version =
      pinned === undefined
        ? flow.versions.reduce<LibraryFlow["versions"][number] | undefined>(
            (latest, each) =>
              latest === undefined || each.version > latest.version ? each : latest,
            undefined,
          )
        : flow.versions.find((each) => each.version === Number(pinned));
    if (version === undefined) {
      errors.push({
        path,
        message:
          pinned === undefined
            ? `the flow \`${name}\` has no published version yet`
            : `the flow \`${name}\` has no version ${pinned}`,
      });
      return undefined;
    }
    return {
      ref: `org://${name}@${version.version}`,
      stages: version.stages,
      edges: version.edges,
    };
  };
  const pipeline = (found: { stages: unknown; edges: unknown }) => {
    const { edges: _, ...withoutEdges } = rest;
    return {
      ...withoutEdges,
      stages: found.stages,
      ...(found.edges !== undefined && { edges: found.edges }),
    };
  };
  const main =
    flows.default === undefined ? undefined : resolve(flows.default, ["flows", "default"]);
  const rules = Array.isArray(flows.rules) ? flows.rules : undefined;
  const resolvedRules = rules?.map((rule, index) => {
    if (!isObject(rule)) return rule;
    const found = resolve(rule.flow, ["flows", "rules", index, "flow"]);
    if (found === undefined) return rule;
    if (found.ref !== (main?.ref ?? "own")) alternatives.set(found.ref, pipeline(found));
    return { ...rule, flow: found.ref };
  });
  // The rules and the default, with the versions they are, are read with the rest.
  const resolvedFlows = {
    ...flows,
    ...(main !== undefined && { default: main.ref }),
    ...(resolvedRules !== undefined && { rules: resolvedRules }),
  };
  const base = main === undefined ? rest : pipeline(main);
  return {
    main: { ...base, flows: resolvedFlows },
    ...(main !== undefined && main.ref !== "own" && { mainRef: main.ref }),
    alternatives,
    errors,
  };
}

/** Why a project's own file may not write a stage of this kind; none for the others. */
const ORGANIZATION_KINDS: Record<string, string> = {
  check: "a `check` stage runs an image on the code",
  external: "an `external` stage sends the ticket's data to another system, signed with a secret",
};

/** An `external` stage that asks only the project's own CI/CD. */
export function ownPipeline(stage: Record<string, unknown>): boolean {
  return (
    stage.kind === "external" &&
    stage.pipeline !== undefined &&
    stage.url === undefined &&
    stage.jira === undefined &&
    stage.servicenow === undefined
  );
}

/**
 * A `check` stage runs an image of someone's choosing on the project's code,
 * and an `external` one sends its data out: administrators define them, in
 * the organization's library and its flows. A project's own file only uses them.
 */
export function ownCheckStages(input: unknown): { path: PathKey[]; message: string }[] {
  if (!isObject(input) || !isObject(input.stages)) return [];
  return Object.entries(input.stages).flatMap(([name, stage]) => {
    // One that asks the project's own CI/CD sends nothing out: the project may write it.
    const why =
      isObject(stage) && typeof stage.kind === "string" && !ownPipeline(stage)
        ? ORGANIZATION_KINDS[stage.kind]
        : undefined;
    return why === undefined
      ? []
      : [
          {
            path: ["stages", name, "kind"],
            message: `${why}, so your organization defines it: use one of its library with \`uses: org://<name>\`, or a flow of its own`,
          },
        ];
  });
}

/**
 * Stages that `uses: org://<name>` become that stage of the organization's
 * library, with all its settings: the project adds only a `description`.
 */
function fromLibrary(
  input: unknown,
  library: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
): {
  input: unknown;
  origins: Map<string, string>;
  errors: { path: PathKey[]; message: string }[];
} {
  const origins = new Map<string, string>();
  const errors: { path: PathKey[]; message: string }[] = [];
  if (!isObject(input) || !isObject(input.stages)) return { input, origins, errors };
  const stages = Object.fromEntries(
    Object.entries(input.stages).map(([name, stage]) => {
      if (!isObject(stage) || typeof stage.uses !== "string" || !stage.uses.startsWith("org://")) {
        return [name, stage];
      }
      const uses = stage.uses;
      const found = library?.[uses.slice("org://".length)];
      // Without the library, as when an editor checks the file, validation says so.
      if (library === undefined) return [name, stage];
      if (found === undefined) {
        const [stageName, version] = uses.slice(6).split("@");
        errors.push({
          path: ["stages", name, "uses"],
          message:
            version !== undefined && library[stageName as string] !== undefined
              ? `your organization's library has no version ${version} of \`${stageName}\``
              : `your organization's library has no stage \`${stageName}\``,
        });
        return [name, stage];
      }
      const own = Object.keys(stage).filter((key) => key !== "uses" && key !== "description");
      for (const key of own) {
        errors.push({
          path: ["stages", name, key],
          message: `\`${key}\` comes from \`${uses}\` in your organization's library; here only \`description\``,
        });
      }
      origins.set(name, uses);
      const description = stage.description ?? found.description;
      return [name, { ...found, ...(description !== undefined && { description }) }];
    }),
  );
  return { input: { ...input, stages }, origins, errors };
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
