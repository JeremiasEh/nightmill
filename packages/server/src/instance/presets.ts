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

/** Which changes may go in without a human. */
export const AUTONOMY = {
  none: "Every change waits for a human",
  low: "Low-risk changes merge by themselves",
  medium: "Low- and medium-risk changes merge by themselves",
} as const;
export type Autonomy = keyof typeof AUTONOMY;

export const STORY_PROMPT = `Turn the ticket into a user story that a developer can build and a reviewer can check, without reading the ticket again.

Write it in this form:

- **Story:** "As a …, I want …, so that …", in one or two sentences.
- **Context:** what the code does today that matters here, with the files. Read the code to find out; do not guess.
- **Acceptance criteria:** numbered, each one observable from outside, such as a request and its answer. Cover errors and edge cases, not only the normal case.
- **Out of scope:** what the ticket might seem to ask for but this story does not do.
- **Open questions:** what the ticket leaves open, and the answer you assumed for each.

Keep it short: a page at most. Write no code and no tests; the next stage does that.
`;

export const ARCHITECTURE_PROMPT = `Propose what the ticket changes in the architecture, before anyone builds it.

The architecture is a LikeC4 model in \`architecture/\`, in C4 terms: systems and the people who use them, the containers a system consists of (applications, services, databases), and the components of a container. \`architecture/spec.c4\` defines these element kinds; keep it.

1. Read the story and the code, to see what the ticket touches.
2. If the model does not yet describe that part of the system as it is today, add it first, as the code shows it: do not guess.
3. Then change the model as the ticket needs: new or changed elements, relations with what they carry (such as "reads orders over HTTPS"), technologies. Remove what the ticket takes away. Keep the names of what stays, so that the change shows as a change.
4. Make sure views show what changed: a view of each affected system with \`include *\` is often enough.
5. If you decide something that someone could reasonably have decided otherwise, such as a new service rather than a module, or a database, write an architecture decision record in \`docs/adr/<ticket>.md\`: context, decision, the options you did not take and why, consequences. Otherwise write none.

Model only what matters to understand the system; no classes or functions. Write no code; the next stage does that, from your model.
`;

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
}): Record<string, string> {
  const { preset, autonomy, agent, model, rater } = options;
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
  lines.push("stages:");
  if (preset === "story" || preset === "architecture") {
    lines.push(
      "  story: # a human reads the story before anything is built",
      `    agent: ${agent}`,
      "    prompt: repo://.nightmill/story.md",
      "    delivers: docs/stories/<ticket>.md",
      "    questions: true # asks if the ticket leaves a decision open",
      "    autoApprove: false",
    );
  }
  if (preset === "architecture") {
    lines.push(
      "  architecture: # a human approves the change to the model before it is built",
      `    agent: ${agent}`,
      "    prompt: repo://.nightmill/architecture.md",
      "    delivers: [architecture/, docs/adr/<ticket>.md] # the LikeC4 model, and a decision record",
      "    autoApprove: false",
    );
  }
  lines.push(
    `  implementation: { agent: ${agent}, gate: review }`,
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
  if (preset !== "direct") files[".nightmill/story.md"] = STORY_PROMPT;
  if (preset === "architecture") {
    files[".nightmill/architecture.md"] = ARCHITECTURE_PROMPT;
    files["architecture/spec.c4"] = C4_SPEC;
  }
  return files;
}
