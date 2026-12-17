/** How a new project works, as the project wizard offers it. */
export const PRESETS = {
  /** A ticket goes straight to code; a human reviews the pull request. */
  direct: "Straight to code",
  /** An agent writes a user story first, a human approves it, then the code follows. */
  story: "Story first",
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
  model: string;
  /** Rates each change, if anything may go in without a human. */
  rater: string;
}): Record<string, string> {
  const { preset, autonomy, agent, model, rater } = options;
  const lines = [
    SCHEMA,
    "# How nightmill works on this repository. Changes take effect once merged.",
    "version: 1",
    "models:",
    `  default: ${model}`,
  ];
  if (autonomy !== "none") {
    lines.push(
      "risk:",
      `  assess: { model: ${rater} } # rates each change: low, medium or high`,
      `  autoApprove: ${autonomy} # high risk always waits for a human`,
      "  autoMerge: true # once the checks of the pull request have passed",
    );
  }
  lines.push("stages:");
  if (preset === "story") {
    lines.push(
      "  story: # a human reads the story before anything is built",
      `    agent: ${agent}`,
      "    prompt: repo://.nightmill/story.md",
      "    delivers: docs/stories/<ticket>.md",
      "    questions: true # asks if the ticket leaves a decision open",
      "    autoApprove: false",
    );
  }
  lines.push(`  implementation: { agent: ${agent}, gate: review }`);
  const files: Record<string, string> = { "factory.yaml": `${lines.join("\n")}\n` };
  if (preset === "story") files[".nightmill/story.md"] = STORY_PROMPT;
  return files;
}
