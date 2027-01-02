import { ClaudeCodeSettings } from "@nightmill/agent-claude-code";
import { CodexSettings } from "@nightmill/agent-codex";
import { CustomSettings } from "@nightmill/agent-custom";
import { GeminiCliSettings } from "@nightmill/agent-gemini-cli";
import { OpenCodeSettings } from "@nightmill/agent-opencode";
import type { BuiltinCheck } from "@nightmill/core";
import { z } from "zod";
import type { InstanceConfig } from "./config.js";

/** The agent runtimes nightmill brings. */
export const AGENT_PLUGINS = ["claude-code", "opencode", "codex", "gemini-cli"] as const;
export type AgentPlugin = (typeof AGENT_PLUGINS)[number];
/** An image of the company's own, or of others, that keeps to the agent contract. */
export const CUSTOM_PLUGIN = "custom";
/** What an agent can be built on, in the web interface. */
export const AGENT_KINDS = [...AGENT_PLUGINS, CUSTOM_PLUGIN] as const;
type AgentKind = (typeof AGENT_KINDS)[number];

/**
 * The harness versions this release of nightmill pins in its agent images
 * (`images/agent-*\/Dockerfile`); a test keeps them the same. They change
 * only with a release, on purpose.
 */
export const AGENT_VERSIONS: Record<AgentPlugin, string> = {
  "claude-code": "2.1.341",
  opencode: "1.19.6",
  codex: "0.180.0",
  "gemini-cli": "0.74.1",
};

/** The environment variables with the ids of the agent images the deployment builds. */
export const AGENT_IMAGES: Record<AgentPlugin, string> = {
  "claude-code": "NIGHTMILL_CLAUDE_CODE_IMAGE",
  opencode: "NIGHTMILL_OPENCODE_IMAGE",
  codex: "NIGHTMILL_CODEX_IMAGE",
  "gemini-cli": "NIGHTMILL_GEMINI_CLI_IMAGE",
};

/** The environment variables with the ids of nightmill's check images (images/check-*). */
export const CHECK_IMAGES: Record<BuiltinCheck, string> = {
  "secret-scan": "NIGHTMILL_CHECK_SECRETS_IMAGE",
  "licence-check": "NIGHTMILL_CHECK_LICENCES_IMAGE",
};
/** The images of nightmill's checks that the deployment has. */
export const checkImages = (env: Record<string, string | undefined> = process.env) =>
  Object.fromEntries(
    Object.entries(CHECK_IMAGES).flatMap(([check, variable]) =>
      env[variable] ? [[check, env[variable]]] : [],
    ),
  ) as Partial<Record<BuiltinCheck, string>>;

/** The runtimes whose image the deployment does not have (yet). */
export const missingImages = (env: Record<string, string | undefined> = process.env) =>
  AGENT_PLUGINS.filter((plugin) => !env[AGENT_IMAGES[plugin]]);

/**
 * What the web interface sets of a company's agent. Its other settings, such
 * as the APIs of Bedrock or a model's limits, stay as they are.
 */
export const AgentChange = z.strictObject({
  plugin: z.enum(AGENT_KINDS),
  /** A custom agent: its image, pinned by digest. */
  image: z
    .string()
    .trim()
    .max(500)
    .regex(
      /^[^\s@]+@sha256:[0-9a-f]{64}$/,
      "name the image with its digest: `registry.example.com/agents/x@sha256:<digest>`",
    )
    .optional(),
  /** A custom agent: what starts it in the image; empty for `nightmill-agent`. */
  command: z.array(z.string().min(1).max(1000)).max(50).optional(),
  /** A custom agent: the providers whose API it speaks. */
  providers: z
    .array(
      z
        .string()
        .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
        .max(63),
    )
    .max(50)
    .optional(),
  /** Claude Code: an API key or a subscription; as the egress proxy has it. */
  credential: z.enum(["api-key", "oauth"]).optional(),
  /** Claude Code: a run stops when it has spent this much; null for no limit. */
  maxBudgetUsd: z.number().positive().max(10_000).nullable().optional(),
  /** Claude Code: OpenCode runs the models it cannot, such as OpenAI's. */
  otherModels: z.boolean().optional(),
  /**
   * The model of its stages that name none: `<provider>/<model>` or an alias
   * of the company's models; null for the project's `default`.
   */
  model: z
    .string()
    .trim()
    .max(200)
    .regex(
      /^([a-z0-9][a-z0-9-]*\/\S+|[a-z][a-z0-9]*(-[a-z0-9]+)*)$/,
      "use `<provider>/<model>` or an alias",
    )
    .nullable()
    .optional(),
  /** How many of its runs go on at once, in all projects together; null for no limit. */
  maxRuns: z.int().min(1).max(100).nullable().optional(),
  /** What it is for and how it works, in Markdown, before each stage's prompt; null for none. */
  instructions: z.string().trim().max(20_000).nullable().optional(),
  /** MCP servers of `policies.mcp` it always has; left out: as they are. */
  mcp: z
    .array(
      z
        .string()
        .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
        .max(64),
    )
    .max(50)
    .optional(),
  /** Skills of `policies.skills` it always has; left out: as they are. */
  skills: z
    .array(
      z
        .string()
        .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
        .max(64),
    )
    .max(50)
    .optional(),
});
export type AgentChange = z.infer<typeof AgentChange>;

export interface AgentView {
  name: string;
  plugin: string;
  /** A custom agent: its image, command and providers; null for nightmill's own. */
  custom: { image: string; command: string[]; providers: string[] } | null;
  credential: "api-key" | "oauth" | null;
  maxBudgetUsd: number | null;
  /** The plugin for the models its own cannot run. */
  otherModels: string | null;
  /** The model of its stages that name none, or null for the project's `default`. */
  model: string | null;
  /** How many of its runs go on at once, or null for no limit of its own. */
  maxRuns: number | null;
  /** What it is for and how it works, before each stage's prompt; null for none. */
  instructions: string | null;
  /** MCP servers it always has. */
  mcp: string[];
  /** Skills it always has. */
  skills: string[];
  /** Its other settings, by name only: they are changed in the settings. */
  settings: string[];
  /** The projects whose factory.yaml names it. */
  projects: string[];
}

export class AgentSettingsError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "conflict",
  ) {
    super(message);
  }
}

type Stored = Record<string, unknown>;
const TITLES: Record<AgentKind, string> = {
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  custom: "A custom agent",
};
const SCHEMAS = {
  "claude-code": ClaudeCodeSettings,
  opencode: OpenCodeSettings,
  codex: CodexSettings,
  "gemini-cli": GeminiCliSettings,
  custom: CustomSettings,
};
const SHOWN = new Set(["credential", "maxBudgetUsd", "image", "command", "providers"]);
/** What all runtimes take, and so stays when an agent changes its runtime. */
const SHARED = ["home", "gitAuthor"];
/** Only to check the settings: the deployment passes the real image. */
const IMAGE = `sha256:${"0".repeat(64)}`;

const record = (value: unknown): Stored =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...(value as Stored) }
    : {};

export function agentsView(
  config: InstanceConfig,
  used: { slug: string; agents: string[] }[],
): AgentView[] {
  const sorted = Object.entries(config.agents).sort(([a], [b]) => a.localeCompare(b));
  return sorted.map(([name, agent]) => {
    const settings = record(agent.with);
    const credential = settings.credential;
    const budget = settings.maxBudgetUsd;
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((each) => typeof each === "string") : [];
    return {
      name,
      plugin: agent.plugin,
      custom:
        agent.plugin === CUSTOM_PLUGIN
          ? {
              image: typeof settings.image === "string" ? settings.image : "",
              command: strings(settings.command),
              providers: strings(settings.providers),
            }
          : null,
      credential:
        agent.plugin === "claude-code" ? (credential === "oauth" ? "oauth" : "api-key") : null,
      maxBudgetUsd: typeof budget === "number" ? budget : null,
      otherModels: agent.otherModels?.plugin ?? null,
      model: agent.model ?? null,
      maxRuns: agent.maxRuns ?? null,
      instructions: agent.instructions ?? null,
      mcp: agent.mcp,
      skills: agent.skills,
      settings: Object.keys(settings).filter((key) => !SHOWN.has(key)),
      projects: used
        .filter((project) => project.agents.includes(name))
        .map((project) => project.slug)
        .sort(),
    };
  });
}

/** The stored agents with `name` set as `change` says; checked as its runtime will. */
export function changeAgent(stored: unknown, name: string, change: AgentChange): Stored {
  const agents = record(stored);
  const before = record(agents[name]);
  const same = before.plugin === change.plugin;
  const settings = same
    ? record(before.with)
    : Object.fromEntries(
        Object.entries(record(before.with)).filter(
          // A custom agent makes its own commits.
          ([key]) => SHARED.includes(key) && (change.plugin !== CUSTOM_PLUGIN || key === "home"),
        ),
      );
  const agent: Stored = { plugin: change.plugin };
  if (change.plugin === "claude-code") {
    if (change.credential !== undefined) settings.credential = change.credential;
    if (change.maxBudgetUsd === null) delete settings.maxBudgetUsd;
    else if (change.maxBudgetUsd !== undefined) settings.maxBudgetUsd = change.maxBudgetUsd;
  } else if (change.credential !== undefined || typeof change.maxBudgetUsd === "number") {
    throw new AgentSettingsError(
      `${TITLES[change.plugin]} has no credential or budget of its own: the egress proxy holds the credentials, and the project's budget counts`,
      "invalid",
    );
  }
  const custom = change.plugin === CUSTOM_PLUGIN;
  if (custom) {
    if (change.image !== undefined) settings.image = change.image;
    if (change.command !== undefined) {
      if (change.command.length > 0) settings.command = change.command;
      else delete settings.command;
    }
    if (change.providers !== undefined) settings.providers = change.providers;
  } else if (
    change.image !== undefined ||
    change.command !== undefined ||
    change.providers !== undefined
  ) {
    throw new AgentSettingsError(
      `${TITLES[change.plugin]} comes with nightmill: the deployment brings its image, and it knows its models`,
      "invalid",
    );
  }
  const schema = SCHEMAS[change.plugin];
  // nightmill's own get their image from the deployment; a custom agent names its own.
  const checked = schema.safeParse(custom ? settings : { ...settings, image: IMAGE });
  if (!checked.success) {
    const problem = checked.error.issues[0];
    throw new AgentSettingsError(
      `${name}: ${problem?.path.join(".") || "settings"} ${problem?.message ?? "are not valid"}`,
      "invalid",
    );
  }
  if (Object.keys(settings).length > 0) agent.with = settings;
  const other =
    change.otherModels === undefined
      ? same
        ? before.otherModels
        : undefined
      : change.otherModels && change.plugin === "claude-code"
        ? (same && before.otherModels) || { plugin: "opencode" }
        : undefined;
  if (change.otherModels && change.plugin !== "claude-code") {
    throw new AgentSettingsError(
      `only Claude Code passes other models on; ${TITLES[change.plugin]} runs its own`,
      "invalid",
    );
  }
  if (other !== undefined) agent.otherModels = other;
  // Kept as they were unless the change says otherwise; null takes them away.
  const keep = (key: "model" | "maxRuns" | "instructions") => {
    const value = change[key] === undefined ? before[key] : change[key];
    if (value !== null && value !== undefined && value !== "") agent[key] = value;
  };
  keep("model");
  keep("maxRuns");
  keep("instructions");
  for (const key of ["mcp", "skills"] as const) {
    const list = change[key] ?? (Array.isArray(before[key]) ? before[key] : []);
    if (list.length > 0) agent[key] = [...new Set(list)];
  }
  agents[name] = agent;
  return agents;
}

/** The stored agents without `name`; refused while a project or the company uses it. */
export function removeAgent(
  stored: unknown,
  name: string,
  inUse: { projects: string[]; companyRisk: boolean },
): Stored {
  const agents = record(stored);
  if (!Object.hasOwn(agents, name)) {
    throw new AgentSettingsError(`there is no agent ${name}`, "invalid");
  }
  if (inUse.projects.length > 0) {
    throw new AgentSettingsError(
      `${inUse.projects.join(", ")} ${inUse.projects.length === 1 ? "works" : "work"} with ${name}: change their factory.yaml first`,
      "conflict",
    );
  }
  if (inUse.companyRisk) {
    throw new AgentSettingsError(
      `the company's risk rating uses ${name}: change risk.assess first`,
      "conflict",
    );
  }
  if (Object.keys(agents).length === 1) {
    throw new AgentSettingsError("nightmill needs at least one agent", "conflict");
  }
  delete agents[name];
  return agents;
}
