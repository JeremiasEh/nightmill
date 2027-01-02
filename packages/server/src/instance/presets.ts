import type { BuiltinFlowName, FlowPolicy } from "@nightmill/core";
/** How a new project works, as the project wizard offers it. */
export const PRESETS = {
  /** A ticket goes straight to code; a human reviews the pull request. */
  direct: "Straight to code",
  /** An agent writes a user story first, a human approves it, then the code follows. */
  story: "Story first",
  /** As `story`, and an agent then proposes the change to the architecture model, which a human approves. */
  architecture: "Story and architecture first",
} as const;
export type Preset = keyof typeof PRESETS;

/** nightmill's flow each of them is. */
export const PRESET_FLOWS = {
  direct: "quick",
  story: "story",
  architecture: "architecture",
} as const satisfies Record<Preset, BuiltinFlowName>;

/** Which changes may go in without a human. */
export const AUTONOMY = {
  none: "Every change waits for a human",
  low: "Low-risk changes merge by themselves",
  medium: "Low- and medium-risk changes merge by themselves",
} as const;
export type Autonomy = keyof typeof AUTONOMY;

/** The C4 element kinds, for a project's LikeC4 model to start from. */
export const C4_SPEC = `// The C4 model's kinds of elements: https://c4model.com
specification {
  element person {
    style { shape person }
  }
  element softwareSystem
  element container
  element component
  element database {
    style { shape storage }
  }
}
`;

const SCHEMA =
  "# yaml-language-server: $schema=https://raw.githubusercontent.com/JeremiasEh/nightmill/main/schemas/factory.schema.json";

/**
 * The files a new project starts with: `factory.yaml`, and the prompts it
 * names. Plain YAML with comments, for people to read and change.
 */
export function projectFiles(options: {
  preset: Preset;
  autonomy: Autonomy;
  /** The agent under `agents` that does the work. */
  agent: string;
  /** Without it, the company's `default`, which then follows the company's models. */
  model?: string;
  /** Rates each change, if anything may go in without a human; without it, the stage's model. */
  rater?: string;
  /** Which flows the organization lets the project take. */
  flowPolicy?: FlowPolicy | undefined;
}): Record<string, string> {
  const { preset, autonomy, agent, model, rater, flowPolicy } = options;
  const lines = [
    SCHEMA,
    "# How nightmill works on this repository. Changes take effect once merged.",
    "version: 1",
  ];
  if (model === undefined) {
    lines.push(
      "# The company's models (Models). Your own: models: { default: <provider>/<model> }",
    );
  } else {
    lines.push("models:", `  default: ${model}`);
  }
  if (autonomy !== "none") {
    lines.push(
      "risk:",
      rater === undefined
        ? "  assess: agent # rates each change: low, medium or high"
        : `  assess: { model: ${rater} } # rates each change: low, medium or high`,
      `  autoApprove: ${autonomy} # high risk always waits for a human`,
      "  autoMerge: true # once the checks of the pull request have passed",
    );
  }
  // The way of working is one of nightmill's flows, linked: it follows nightmill's versions.
  const own = `nightmill://${PRESET_FLOWS[preset]}`;
  if (flowPolicy?.mode === "enforced") {
    lines.push(
      "flows: # your organization sets the flow (Policies → Flows)",
      `  agent: ${agent} # does the work of nightmill's flows`,
    );
  } else {
    // Among those the organization offers, the preset's if it is one.
    const offered = flowPolicy?.offer.find((ref) => ref.replace(/@\d+$/, "") === own);
    const flow = flowPolicy === undefined ? own : (offered ?? flowPolicy.offer[0] ?? own);
    lines.push(
      "flows:",
      flow === own || flow === offered
        ? `  default: ${flow} # ${PRESETS[preset].toLowerCase()}; its stages are on the project's page`
        : `  default: ${flow} # of those your organization offers; its stages are on the project's page`,
      `  agent: ${agent} # does the work of nightmill's flows`,
      ...(flowPolicy === undefined
        ? ["# Stages of your own instead: stages: { … }, and leave out flows."]
        : []),
    );
  }
  lines.push(
    "tasks:",
    "  readiness: # Projects makes tickets of what the readiness check finds missing",
    `    agent: ${agent}`,
    "    on: { readiness: true }",
    "    gate: review",
    "  follow-up: # agents propose what they noticed but left alone; a person starts it",
    `    agent: ${agent}`,
    "    on: { followUps: true }",
    "    gate: review",
  );
  const files: Record<string, string> = { "factory.yaml": `${lines.join("\n")}\n` };
  if (preset === "architecture") files["architecture/spec.c4"] = C4_SPEC;
  return files;
}
