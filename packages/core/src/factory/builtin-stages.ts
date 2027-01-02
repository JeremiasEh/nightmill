import { insertAfter } from "../flow/graph.js";
import type { AgentStage, FactoryConfig } from "./config.js";
import { deliversDocuments } from "./documents.js";

/**
 * Stages that come with nightmill: an agent checks the work of the stages
 * before it for one concern, changes nothing, and sends back what has to be
 * fixed. A project adds one with `uses`; the organization can require them.
 */
export const BUILTIN_STAGES = {
  "security-review": {
    title: "Security review",
    description: "Looks for security problems the change brings in.",
    instructions: [
      "Check the change for security problems it brings in, and only those: injection (SQL, shell, templates, paths), missing or wrong authentication and authorization, secrets in code, logs or errors, unsafe handling of untrusted input and files, cross-site scripting and request forgery, weak or home-made cryptography, unsafe deserialization, and new dependencies that are unmaintained or more than the task needs.",
      "Follow untrusted input from where it enters to where it is used before you report it. Report only what an attacker could use, with how; leave out general hardening the change does not touch.",
    ].join("\n"),
  },
  "migration-review": {
    title: "Database migration review",
    description: "Checks that database migrations are safe to run on live data.",
    instructions: [
      "Check the database migrations and schema changes in the change. If it has none, approve and say so in one sentence.",
      "Otherwise check that each can run on a live database with data: no data is lost or silently changed; the code running before and after the deploy works with the schema in between (columns added before they are used, removed only after nothing uses them); no long lock on a large table (adding a column with a volatile default, an index without `CONCURRENTLY` where the database has it, rewriting a table); a way back if it fails; and that migrations and the schema the code expects agree.",
    ].join("\n"),
  },
  "api-compatibility": {
    title: "API compatibility",
    description: "Finds changes that break those who use an API.",
    instructions: [
      "Check whether the change breaks those who use what this code offers: HTTP and RPC APIs (removed or renamed endpoints and fields, new required fields, changed types, status codes or meanings), exported functions and types of a library, command-line flags and output that scripts read, configuration keys, events and file formats.",
      "If it offers nothing of the kind, or changes nothing of it, approve and say so in one sentence. A break is fine only where the change makes it on purpose and says so, such as a new major version, a deprecation that is kept working, or a note in the changelog; otherwise ask for a compatible way.",
    ].join("\n"),
  },
  "accessibility-review": {
    title: "Accessibility review",
    description: "Checks changes to a user interface for accessibility.",
    instructions: [
      "Check the changes to a user interface for accessibility, as the Web Content Accessibility Guidelines (WCAG) 2.2, level AA, ask. If the change has no user interface, approve and say so in one sentence.",
      "Look at: everything can be reached and used with a keyboard, with visible focus; form fields, buttons and images have accessible names; headings, landmarks and roles say what things are; contrast of text and controls; nothing depends on colour alone; changes that appear are announced; motion can be avoided. Run the project's accessibility checks if it has any.",
    ].join("\n"),
  },
  "docs-review": {
    title: "Documentation review",
    description: "Checks that the documentation says what the change does.",
    instructions: [
      "Check that the documentation matches the change: what users, operators or other developers need to know about new or changed behaviour, settings, commands or APIs is written where they look for it (README, docs, help texts, changelog), and nothing there is wrong now.",
      "If the change makes no difference anyone needs to read about, approve and say so in one sentence. Ask only for documentation that is missing or wrong, not for style.",
    ].join("\n"),
  },
} as const satisfies Record<string, { title: string; description: string; instructions: string }>;

export type BuiltinStage = keyof typeof BUILTIN_STAGES;
export const BUILTIN_STAGE_NAMES = Object.keys(BUILTIN_STAGES) as BuiltinStage[];

/** A stage that may change code: an agent that neither only looks nor only writes documents. */
export function changesCode(stage: FactoryConfig["stages"][number]): stage is AgentStage {
  return stage.kind === "agent" && !stage.verifies && !deliversDocuments(stage.delivers);
}

/**
 * Adds the built-in stages the organization requires and the pipeline does
 * not use after its last stage that changes code: each right after the last stage that changes code, with its
 * agent and model, and an `auto` gate. Says what it added in `limited`.
 */
export function applyRequiredStages(
  config: FactoryConfig,
  required: readonly BuiltinStage[],
): FactoryConfig {
  const last = config.stages.findLastIndex(changesCode);
  // Only where it sees all the code: one of the project's own before that checks less. And
  // only one that always runs: a condition could leave it out.
  const used = new Set(
    config.stages
      .slice(last + 1)
      .flatMap((stage) =>
        stage.kind === "agent" && stage.uses && stage.when === undefined ? [stage.uses] : [],
      ),
  );
  const missing = required.filter((name) => !used.has(name));
  if (missing.length === 0) return config;
  const notes = [...(config.limited ?? [])];
  if (last === -1) {
    notes.push(
      `stages: no stage changes code, so ${missing.map((name) => `\`${name}\``).join(", ")} is left out`,
    );
    return { ...config, limited: notes };
  }
  const code = config.stages[last] as AgentStage;
  const names = new Set(config.stages.map((stage) => stage.name));
  const added: AgentStage[] = missing.map((uses) => {
    let name: string = uses;
    for (let n = 2; names.has(name); n++) name = `${uses}-${n}`;
    names.add(name);
    notes.push(
      `stages: \`${name}\` added after \`${code.name}\`, because the organization requires it`,
    );
    return {
      name,
      kind: "agent",
      agent: code.agent,
      model: code.model,
      network: [],
      settings: {},
      mcp: [],
      gate: { mode: "auto", approvers: [] },
      verifies: true,
      uses,
    };
  });
  return { ...config, ...insertAfter(config, code.name, added), limited: notes };
}
