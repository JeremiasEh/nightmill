import { posix } from "node:path";
import {
  type AgentEvent,
  type AgentInvocation,
  type AgentRuntime,
  type AgentTask,
  buildPrompt,
  SECRET_PLACEHOLDER,
  skillFile,
} from "@nightmill/sdk";
import { z } from "zod";
import { EventReader } from "./events.js";

const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;
const PROVIDER = /^[a-z][a-z0-9-]*$/;

export const GeminiCliSettings = z.strictObject({
  /** Image with Gemini CLI, built from `images/agent-gemini-cli`, pinned by digest. */
  image: z.string().regex(PINNED_IMAGE, "pin the image by digest"),
  /**
   * Providers of the egress proxy with the `vertex` plugin: Gemini CLI speaks
   * Gemini's own API, which only Vertex AI serves among them.
   */
  providers: z.array(z.string().regex(PROVIDER)).min(1).default(["vertex"]),
  /** The run user's home, as set by the runner. */
  home: z.string().startsWith("/").default("/home/nightmill"),
  /** Author of the agent's commits. */
  gitAuthor: z
    .strictObject({ name: z.string().min(1), email: z.string().min(3) })
    .default({ name: "nightmill", email: "nightmill@users.noreply.localhost" }),
});
export type GeminiCliSettings = z.infer<typeof GeminiCliSettings>;
export type GeminiCliSettingsInput = z.input<typeof GeminiCliSettings>;

/** Google's models, as Vertex AI names them for nightmill: `vertex/google/gemini-2.5-pro`. */
const GOOGLE_MODEL = /^([^/]+)\/google\/([^/]+)$/;

/** `vertex/google/gemini-2.5-pro` → `vertex` and `gemini-2.5-pro`. */
function splitModel(model: string): { provider: string; name: string } {
  const match = GOOGLE_MODEL.exec(model);
  if (match === null) {
    throw new Error(
      `Gemini CLI needs a \`<provider>/google/<model>\` model, such as vertex/google/gemini-2.5-pro, not \`${model}\``,
    );
  }
  return { provider: match[1] as string, name: match[2] as string };
}

function gitConfig(author: { name: string; email: string }): string {
  const value = (text: string) => `"${text.replace(/["\\\n]/g, "")}"`;
  return [
    "[user]",
    `\tname = ${value(author.name)}`,
    `\temail = ${value(author.email)}`,
    "[commit]",
    "\tgpgsign = false",
    "",
  ].join("\n");
}

/** Where the image keeps nightmill's settings, which win over the others. */
export const SYSTEM_SETTINGS = "/etc/gemini-cli/settings.json";
/**
 * Allowed when a run has no MCP server: Gemini CLI reads an empty list as
 * "all", which would let the repository's settings add some.
 */
const NO_MCP_SERVER = "nightmill-none";

/**
 * Gemini CLI, headless: `gemini --output-format stream-json` with the prompt
 * on standard input. It reaches Google's models on Vertex AI through the
 * egress proxy, which adds the credential. It approves its own actions
 * (YOLO): the sandbox nightmill starts it in is the boundary. That needs a
 * workspace it trusts; nightmill's settings in the image take precedence over
 * the repository's, turn its hooks, extensions, subagents and web tools off,
 * and only nightmill's MCP servers are allowed.
 */
export class GeminiCliRuntime implements AgentRuntime {
  readonly #settings: GeminiCliSettings;
  readonly #events = new EventReader();

  constructor(settings: GeminiCliSettingsInput) {
    this.#settings = GeminiCliSettings.parse(settings);
  }

  get image(): string {
    return this.#settings.image;
  }

  /** One of Google's models on a provider with the `vertex` plugin. */
  supports(model: string): boolean {
    const match = GOOGLE_MODEL.exec(model);
    return match !== null && this.#settings.providers.includes(match[1] as string);
  }

  invocation(task: AgentTask): AgentInvocation {
    const { home, gitAuthor, image } = this.#settings;
    const { name } = splitModel(task.model);
    const dir = posix.join(home, ".nightmill");
    const geminiHome = posix.join(home, ".gemini");
    const promptFile = posix.join(dir, "prompt.md");

    const principles = task.organizationPrinciples.map(({ name: principle, text }) => ({
      path: posix.join(dir, "principles", `${principle}.md`),
      content: `${text.trim()}\n`,
    }));
    // Gemini CLI finds skills here, and uses one when its description fits.
    const skills = task.organizationSkills.map(({ name: skill, description, text }) => ({
      path: posix.join(geminiHome, "skills", skill, "SKILL.md"),
      content: skillFile(skill, description, text),
    }));
    const settings = {
      model: { name },
      // Each request on the run's model, also those Gemini CLI makes for
      // itself, such as compressing the conversation or checking for loops:
      // a project may allow no other.
      modelConfigs: {
        customOverrides: [{ match: { overrideScope: "core" }, modelConfig: { model: name } }],
      },
      mcpServers: Object.fromEntries(
        task.mcpServers.map((server) => [server.name, { httpUrl: server.url }]),
      ),
    };
    const files = [
      ...principles,
      ...skills,
      {
        path: promptFile,
        content: buildPrompt(
          task,
          principles.map(({ path }) => path),
        ),
      },
      {
        path: posix.join(geminiHome, "settings.json"),
        content: `${JSON.stringify(settings, null, 2)}\n`,
      },
      { path: posix.join(home, ".gitconfig"), content: gitConfig(gitAuthor) },
    ];
    const servers =
      task.mcpServers.length > 0 ? task.mcpServers.map((s) => s.name) : [NO_MCP_SERVER];

    return {
      image,
      // The prompt goes in on standard input.
      command: [
        "/bin/sh",
        "-c",
        'cd "$1" && shift && exec gemini --output-format stream-json --approval-mode yolo --skip-trust --extensions none "$@" < "$0"',
        promptFile,
        task.workspace,
        "--model",
        name,
        ...servers.flatMap((server) => ["--allowed-mcp-server-names", server]),
      ],
      env: {
        // Vertex AI with a key, as in its express mode: the proxy's address,
        // and its placeholder, for which it puts in an access token, and its
        // own project and region.
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_VERTEX_BASE_URL: task.modelEndpoint,
        GOOGLE_API_KEY: SECRET_PLACEHOLDER,
        // Set, if empty: a `.env` of the repository sets only what is not.
        GOOGLE_CLOUD_PROJECT: "",
        GOOGLE_CLOUD_LOCATION: "",
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: SYSTEM_SETTINGS,
        // One process: it would start itself again to give Node more memory.
        GEMINI_CLI_NO_RELAUNCH: "true",
        NO_BROWSER: "true",
      },
      files,
      egress: [],
    };
  }

  parseLine(line: string): AgentEvent[] {
    return this.#events.read(line);
  }
}
