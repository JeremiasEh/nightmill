/**
 * Flows that come with nightmill: a project takes one with
 * `flows: { default: nightmill://<name> }`. Their agent stages are done by
 * `flows.agent`, or else the first of the instance's agents. A change to one
 * is a new version here, so that a ticket keeps the one it started with.
 */

/** Prompts that come with nightmill, for stages that write `prompt: nightmill://<name>`. */
const STORY_PROMPT = `Turn the ticket into a user story that a developer can build and a reviewer can check, without reading the ticket again.

Write it in this form:

- **Story:** "As a …, I want …, so that …", in one or two sentences.
- **Context:** what the code does today that matters here, with the files. Read the code to find out; do not guess.
- **Acceptance criteria:** numbered, each one observable from outside, such as a request and its answer. Cover errors and edge cases, not only the normal case.
- **Out of scope:** what the ticket might seem to ask for but this story does not do.
- **Open questions:** what the ticket leaves open, and the answer you assumed for each.

Keep it short: a page at most. Write no code and no tests; the next stage does that.
`;

const ARCHITECTURE_PROMPT = `Propose what the ticket changes in the architecture, before anyone builds it.

The architecture is a LikeC4 model in \`architecture/\`, in C4 terms: systems and the people who use them, the containers a system consists of (applications, services, databases), and the components of a container. \`architecture/spec.c4\` defines these element kinds; keep it, or write it first if it is missing, with \`person\`, \`softwareSystem\`, \`container\`, \`component\` and \`database\`.

1. Read the story and the code, to see what the ticket touches.
2. If the model does not yet describe that part of the system as it is today, add it first, as the code shows it: do not guess.
3. Then change the model as the ticket needs: new or changed elements, relations with what they carry (such as "reads orders over HTTPS"), technologies. Remove what the ticket takes away. Keep the names of what stays, so that the change shows as a change.
4. Make sure views show what changed: a view of each affected system with \`include *\` is often enough.
5. If you decide something that someone could reasonably have decided otherwise, such as a new service rather than a module, or a database, write an architecture decision record in \`docs/adr/<ticket>.md\`: context, decision, the options you did not take and why, consequences. Otherwise write none.

Model only what matters to understand the system; no classes or functions. Write no code; the next stage does that, from your model.
`;

export const BUILTIN_PROMPTS = {
  story: STORY_PROMPT,
  architecture: ARCHITECTURE_PROMPT,
} as const;
export type BuiltinPrompt = keyof typeof BUILTIN_PROMPTS;
export const BUILTIN_PROMPT_NAMES = Object.keys(BUILTIN_PROMPTS) as BuiltinPrompt[];

/** Stands for the agent that does a built-in flow's work. */
export const FLOW_AGENT = "$agent";

const story = {
  agent: FLOW_AGENT,
  prompt: "nightmill://story",
  delivers: "docs/stories/<ticket>.md",
  questions: true,
  autoApprove: false,
};
const architecture = {
  agent: FLOW_AGENT,
  prompt: "nightmill://architecture",
  delivers: ["architecture/", "docs/adr/<ticket>.md"],
  autoApprove: false,
};

export interface BuiltinFlow {
  title: string;
  description: string;
  versions: {
    version: number;
    stages: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    edges?: readonly string[];
  }[];
}

export const BUILTIN_FLOWS = {
  quick: {
    title: "Straight to code",
    description: "An agent does the work; its gate decides, by the project's risk rules.",
    versions: [{ version: 1, stages: { implementation: { agent: FLOW_AGENT, gate: "review" } } }],
  },
  story: {
    title: "Story first",
    description:
      "An agent writes a user story, a person reads it before anything is built, then the code follows.",
    versions: [
      {
        version: 1,
        stages: { story, implementation: { agent: FLOW_AGENT, gate: "review" } },
      },
    ],
  },
  architecture: {
    title: "Story and architecture first",
    description:
      "As story first, and an agent then proposes the change to the architecture model, which a person approves.",
    versions: [
      {
        version: 1,
        stages: { story, architecture, implementation: { agent: FLOW_AGENT, gate: "review" } },
      },
    ],
  },
  reviewed: {
    title: "Reviewed",
    description: "An agent does the work, another reviews it, then it is approved.",
    versions: [
      {
        version: 1,
        stages: {
          implementation: { agent: FLOW_AGENT, gate: "auto" },
          review: { kind: "review" },
          approval: { kind: "approval" },
        },
      },
    ],
  },
  secure: {
    title: "Security checked",
    description:
      "After the work, agents check security, API compatibility and database migrations side by side; then it is approved.",
    versions: [
      {
        version: 1,
        stages: {
          implementation: { agent: FLOW_AGENT, gate: "auto" },
          security: { uses: "security-review", agent: FLOW_AGENT },
          compatibility: { uses: "api-compatibility", agent: FLOW_AGENT },
          migrations: { uses: "migration-review", agent: FLOW_AGENT },
          approval: { kind: "approval" },
        },
        edges: [
          "implementation -> [security, compatibility, migrations]",
          "[security, compatibility, migrations] -> approval",
        ],
      },
    ],
  },
  "docs-only": {
    title: "Documentation",
    description: "An agent changes only the documentation, another checks it, then it is approved.",
    versions: [
      {
        version: 1,
        stages: {
          docs: { agent: FLOW_AGENT, delivers: ["docs/", "README.md"], gate: "auto" },
          review: { uses: "docs-review", agent: FLOW_AGENT },
          approval: { kind: "approval" },
        },
      },
    ],
  },
  regulated: {
    title: "Regulated",
    description:
      "A story and the architecture first, each approved; after the work, an agent reviews security while nightmill's images scan for secrets and check licences, side by side; then the risk is rated and two people approve, neither of whom changed it by hand.",
    versions: [
      {
        version: 1,
        stages: {
          story,
          architecture,
          implementation: { agent: FLOW_AGENT, gate: "auto" },
          security: { uses: "security-review", agent: FLOW_AGENT },
          secrets: { uses: "secret-scan" },
          licences: { uses: "licence-check" },
          risk: { kind: "risk" },
          approval: { kind: "approval" },
        },
        edges: [
          "story -> architecture",
          "architecture -> implementation",
          "implementation -> [security, secrets, licences]",
          "[security, secrets, licences] -> risk",
          "risk -> approval",
        ],
      },
      {
        version: 2,
        stages: {
          story,
          architecture,
          implementation: { agent: FLOW_AGENT, gate: "auto" },
          security: { uses: "security-review", agent: FLOW_AGENT },
          secrets: { uses: "secret-scan" },
          licences: { uses: "licence-check" },
          risk: { kind: "risk" },
          approval: { kind: "approval", approvals: 2 },
        },
        edges: [
          "story -> architecture",
          "architecture -> implementation",
          "implementation -> [security, secrets, licences]",
          "[security, secrets, licences] -> risk",
          "risk -> approval",
        ],
      },
    ],
  },
} as const satisfies Record<string, BuiltinFlow>;
export type BuiltinFlowName = keyof typeof BUILTIN_FLOWS;

/** A built-in flow's stages with the agent that does its work. */
export function withFlowAgent(stages: Readonly<Record<string, unknown>>, agent: string) {
  return Object.fromEntries(
    Object.entries(stages).map(([name, stage]) => [
      name,
      typeof stage === "object" &&
      stage !== null &&
      (stage as { agent?: unknown }).agent === FLOW_AGENT
        ? { ...stage, agent }
        : stage,
    ]),
  );
}
