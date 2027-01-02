/**
 * The organization's minimum gates: what no project's `factory.yaml` can go
 * below. They only ever make a pipeline stricter.
 */
import { END, flowOf, groupOf, insertAfter } from "../flow/graph.js";
import { applyRequiredStages, changesCode, type RequiredStage } from "./builtin-stages.js";
import {
  type FactoryConfig,
  type Gate,
  type Stage,
  suitesScript,
  type TestStage,
} from "./config.js";
import { AUTO_APPROVE, type AutoApprove } from "./risk.js";

export interface Minimum {
  /** `review`: `auto` gates wait for a human, as `review` gates do. */
  gate?: "review";
  /** The most risk a project may approve by itself: `none`, `low` or `medium`. */
  autoApprove?: AutoApprove;
  /** `false`: no project merges by itself. */
  autoMerge?: false;
  /**
   * nightmill's stages every pipeline has, reviews and checks: added after the
   * last stage that changes code where missing.
   */
  stages?: readonly RequiredStage[];
  /**
   * Stages of the organization's library every pipeline has, by name: added
   * after the last stage that changes code where missing, as the project
   * would write `uses: org://<name>`.
   */
  library?: readonly string[];
  /**
   * Checks every pipeline runs, such as secret scanning: a shell command each,
   * run in a stage of their own right after the last stage that changes code.
   */
  suites?: Readonly<Record<string, RequiredSuite>>;
  /** The only network profiles projects' stages, suites and sandboxes may use; undefined: any. */
  networks?: readonly string[];
  /**
   * `true`: a stage chooses only its agent, and names no model of its own:
   * the company's agent says which model runs.
   */
  fixedAgents?: true;
}

export interface RequiredSuite {
  description?: string | undefined;
  command: string;
  network: readonly string[];
}

/** The name of the stage that runs the organization's required checks, where the project has none by it. */
export const REQUIRED_CHECKS = "required-checks";

/**
 * Adds a stage that runs the organization's checks right after the last stage
 * that changes code. Their suites are named `org-<name>`, and replace any of
 * the project's by that name.
 */
export function applyRequiredSuites(
  config: FactoryConfig,
  required: Readonly<Record<string, RequiredSuite>>,
): FactoryConfig {
  const entries = Object.entries(required).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return config;
  const notes = [...(config.limited ?? [])];
  const last = config.stages.findLastIndex(changesCode);
  if (last === -1) {
    notes.push("stages: no stage changes code, so the organization's required checks are left out");
    return { ...config, limited: notes };
  }
  const suites = { ...config.suites };
  const names = entries.map(([name, suite]) => {
    const own = `org-${name}`;
    if (Object.hasOwn(config.suites, own)) {
      notes.push(`suites: \`${own}\` is the organization's required check, not the project's`);
    }
    suites[own] = {
      ...(suite.description !== undefined && { description: suite.description }),
      command: suite.command,
      network: [...suite.network],
      required: true,
    };
    return own;
  });
  const taken = new Set(config.stages.map((stage) => stage.name));
  let name = REQUIRED_CHECKS;
  for (let n = 2; taken.has(name); n++) name = `${REQUIRED_CHECKS}-${n}`;
  const after = config.stages[last] as Stage;
  notes.push(
    `stages: \`${name}\` added after \`${after.name}\`, because the organization requires ${names.map((suite) => `\`${suite}\``).join(", ")}`,
  );
  const stage: TestStage = {
    name,
    kind: "tests",
    description: "Checks the organization requires of every change.",
    gate: { mode: "auto", approvers: [] },
    network: [],
    settings: {},
    suites: names,
    run: {
      command: suitesScript(
        names.map((suite) => ({ name: suite, command: suites[suite]?.command ?? "" })),
      ),
      network: [...new Set(names.flatMap((suite) => suites[suite]?.network ?? []))],
    },
    required: true,
  };
  return {
    ...config,
    suites,
    ...insertAfter(config, after.name, [stage]),
    limited: notes,
  };
}

/**
 * Ways of a flow with `edges` that lead from a stage that changes code to a
 * merge or the end past a stage the organization requires: the required
 * stages are added after the last stage in the list that changes code, and a
 * project's edges must not lead around them.
 */
export function bypassedMinimum(config: FactoryConfig, minimum: Minimum): string[] {
  if (config.edges === undefined) return [];
  const flow = flowOf(config);
  const byName = new Map(config.stages.map((stage) => [stage.name, stage]));
  const required: { what: string; is: (name: string) => boolean }[] = [
    ...(minimum.stages ?? []).map((uses) => ({
      what: `\`${uses}\``,
      is: (name: string) => {
        const stage = byName.get(name);
        return stage?.kind === "agent" && stage.uses === uses && stage.when === undefined;
      },
    })),
    ...(minimum.library ?? []).map((library) => ({
      what: `\`org://${library}\``,
      is: (name: string) => isLibraryStage(byName.get(name), library),
    })),
    ...(Object.keys(minimum.suites ?? {}).length > 0
      ? [
          {
            what: "checks",
            is: (name: string) => {
              const stage = byName.get(name);
              return stage?.kind === "tests" && stage.required === true;
            },
          },
        ]
      : []),
  ];
  const ends = (name: string) => name === END || byName.get(name)?.kind === "merge";
  // A stage of a group goes on with its group; a group passes one of its stages only where
  // it waits for all of them.
  const passing = (from: string) => {
    const node = groupOf(flow, from)?.node ?? from;
    return flow.edges
      .filter((edge) => edge.from === node && edge.on === "passed")
      .map(({ to }) => to);
  };
  const through = (is: (name: string) => boolean) => (name: string) => {
    const group = flow.groups?.find(({ node }) => node === name);
    if (group === undefined) return is(name);
    return group.join === "all" ? group.stages.some(is) : group.stages.every(is);
  };
  const problems: string[] = [];
  for (const writer of config.stages.filter(changesCode)) {
    for (const { what, is } of required) {
      // Is a merge or the end reachable from it without passing the required stage?
      const seen = new Set<string>();
      const queue = passing(writer.name);
      let around = false;
      for (let node = queue.pop(); node !== undefined && !around; node = queue.pop()) {
        if (seen.has(node) || through(is)(node)) continue;
        seen.add(node);
        if (ends(node)) around = true;
        else queue.push(...passing(node));
      }
      if (around) {
        problems.push(
          `\`${writer.name}\` leads on past the organization's required ${what}: lead its ways through the stages that come after the last stage that changes code`,
        );
      }
    }
  }
  return problems;
}

/** Whether a stage is the library's `name`, one that always runs. */
function isLibraryStage(stage: Stage | undefined, name: string): boolean {
  if (stage === undefined || !("from" in stage) || stage.from !== `org://${name}`) return false;
  return !("when" in stage && stage.when !== undefined);
}

/**
 * The stages of the library the organization requires that the pipeline
 * lacks after its last stage that changes code, with the name each would
 * get. Undefined if no stage changes code.
 */
export function missingLibraryStages(
  config: FactoryConfig,
  required: readonly string[],
): { library: string; name: string }[] | undefined {
  const last = config.stages.findLastIndex(changesCode);
  if (last === -1) return required.length === 0 ? [] : undefined;
  const after = config.stages.slice(last + 1);
  const names = new Set(config.stages.map((stage) => stage.name));
  return required
    .filter((library) => !after.some((stage) => isLibraryStage(stage, library)))
    .map((library) => {
      // A stage pack's `acme/pci-review` runs as `pci-review`.
      const base = library.slice(library.lastIndexOf("/") + 1);
      let name = base;
      for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
      names.add(name);
      return { library, name };
    });
}

/**
 * The configuration with the required stages of the library `added`,
 * after its last stage that changes code, each with a note.
 */
export function addLibraryStages(config: FactoryConfig, added: readonly Stage[]): FactoryConfig {
  const code = config.stages.findLast(changesCode);
  if (code === undefined || added.length === 0) return config;
  const notes = [
    ...(config.limited ?? []),
    ...added.map(
      (stage) =>
        `stages: \`${stage.name}\` (${"from" in stage ? stage.from : "the library"}) added after \`${code.name}\`, because the organization requires it`,
    ),
  ];
  return { ...config, ...insertAfter(config, code.name, [...added]), limited: notes };
}

/** The configuration within the minimum, with a note for each thing it changed. */
export function applyMinimum(own: FactoryConfig, minimum: Minimum): FactoryConfig {
  // Added first, so that the gates of what it adds are raised as well.
  const withStages = minimum.stages?.length ? applyRequiredStages(own, minimum.stages) : own;
  // After the built-in stages, so that the checks come first: an agent reviews checked work.
  const config = minimum.suites ? applyRequiredSuites(withStages, minimum.suites) : withStages;
  const notes: string[] = [...(config.limited ?? [])];
  const raise = (where: string, gate: Gate): Gate => {
    if (minimum.gate !== "review" || gate.mode !== "auto") return gate;
    notes.push(`${where}: the gate \`auto\` counts as \`review\``);
    return { mode: "review", approvers: gate.approvers };
  };
  const stage = <S extends Stage>(where: string, s: S): S => {
    if (s.kind === "deploy") {
      const environments = s.environments.map((environment) => ({
        ...environment,
        gate: raise(`${where}.${environment.name}`, environment.gate),
      }));
      return { ...s, environments };
    }
    return "gate" in s ? { ...s, gate: raise(where, s.gate) } : s;
  };
  const stages = config.stages.map((s) => stage(s.name, s));
  const tasks = config.tasks.map((task) => ({
    ...task,
    stage: stage(`tasks.${task.name}`, task.stage),
  }));

  let { risk } = config;
  if (risk !== undefined) {
    const cap = minimum.autoApprove;
    if (cap !== undefined && AUTO_APPROVE.indexOf(risk.autoApprove) > AUTO_APPROVE.indexOf(cap)) {
      notes.push(`risk: approves up to \`${cap}\` risk by itself, not \`${risk.autoApprove}\``);
      risk = { ...risk, autoApprove: cap };
    }
    if (minimum.autoMerge === false && risk.autoMerge) {
      notes.push("risk: does not merge by itself");
      risk = { ...risk, autoMerge: false };
    }
  }
  return {
    ...config,
    ...(risk && { risk }),
    stages,
    tasks,
    ...(notes.length > 0 && { limited: notes }),
  };
}
