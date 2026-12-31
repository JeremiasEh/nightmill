/**
 * The agent contract: how nightmill and an agent's container talk, whoever
 * built the container.
 *
 * - In: nightmill writes the run's task as JSON into the container, at the
 *   path in `NIGHTMILL_TASK` (inside the home directory), and starts the
 *   image's command.
 * - Out: the container writes nightmill's events to standard output, one JSON
 *   object per line (`AgentEvent`). Other lines are kept in the log as they
 *   are. Standard error is kept as the log's errors.
 * - The run ends when the command exits: it succeeds with 0 and a `result`
 *   event that says so. A stopped run's container is killed.
 *
 * Everything the agent needs to work, such as the prompt, the model and its
 * endpoint, is in the task; nothing else reaches the container. Credentials
 * never do: the model endpoint is the egress proxy, which adds them.
 *
 * nightmill's own agents keep to it as well: their images are built on the
 * agent base image, whose `nightmill-harness` starts each CLI and translates
 * its output. The versioned JSON Schemas are in `schemas/agent-task.schema.json`
 * and `schemas/agent-event.schema.json`.
 */
import { posix } from "node:path";
import { z } from "zod";
import type { AgentEvent, AgentInvocation, AgentRuntime, AgentTask } from "./agent.js";
import { buildPrompt } from "./agent-prompt.js";

/** The contract's version. A change that an existing agent would not understand gets a new one. */
export const AGENT_CONTRACT = 1;
/** The variable with the task file's path. */
export const AGENT_TASK_VARIABLE = "NIGHTMILL_TASK";
/** Where the task file is, under the home directory. */
export const AGENT_TASK_FILE = ".nightmill/task.json";
/** Where the organization's principles are, under the home directory, one file each. */
export const PRINCIPLES_DIRECTORY = ".nightmill/principles";
/** The command of nightmill's agent base image that runs its own agents' CLIs. */
export const HARNESS_COMMAND = "nightmill-harness";

const text = z.string().max(1_000_000);
const name = z.string().min(1).max(200);

const ReviewCommentSchema = z.object({
  author: z.string(),
  body: text,
  path: z.string().optional(),
  line: z.int().optional(),
  url: z.string().optional(),
});

/** `AgentTask`, as the task file carries it. */
export const AgentTaskSchema = z
  .object({
    runId: name.describe("The run's id"),
    stage: name.describe("The pipeline stage the run is for"),
    model: name.describe("`<provider>/<model>`, as the project's factory.yaml resolves it"),
    modelEndpoint: z
      .string()
      .describe(
        "The base URL for the model's API: nightmill's egress proxy, which adds the credential",
      ),
    prompt: text.describe("The run's instructions, from the stage's prompt and the ticket"),
    instructions: text
      .optional()
      .describe("What the agent is for and how it works, as the organization defines it"),
    readOnly: z
      .literal(true)
      .optional()
      .describe("The run only looks and answers, such as a review: what it changes is dropped"),
    principles: z.array(z.string()).describe("Principles to follow, as paths in the workspace"),
    organizationPrinciples: z
      .array(z.object({ name, text }))
      .describe("The organization's principles that are not in the repository"),
    organizationSkills: z
      .array(z.object({ name, description: text, text }))
      .describe("Skills the agent may use, each with when to use it"),
    feedback: z
      .array(ReviewCommentSchema)
      .describe("Review comments to address, when the stage runs again"),
    mcpServers: z
      .array(z.object({ name, url: z.string() }))
      .describe("MCP servers, each reached through nightmill's MCP proxy"),
    workspace: z.string().describe("The git working copy's absolute path"),
    repositories: z
      .array(
        z.object({
          name,
          repository: z.string(),
          tag: z.string(),
          write: z.boolean().optional(),
          base: z.string().optional(),
        }),
      )
      .optional()
      .describe("The project's other repositories, as tags in the working copy's git"),
  })
  .describe("Everything an agent needs for one run");

/** The task file. */
export const AgentTaskFileSchema = z
  .object({
    contract: z.literal(AGENT_CONTRACT).describe("The contract's version"),
    agent: name.describe(
      "The kind of agent the run is for: the plugin, such as `claude-code`, or `custom`",
    ),
    home: z.string().startsWith("/").describe("The run's home directory, which it may write"),
    settings: z
      .record(z.string(), z.unknown())
      .describe("The agent's settings, as the administrator set them in nightmill"),
    brief: text.describe(
      "The whole prompt, as nightmill's own agents read it: the instructions, the task, the principles, the review feedback, the other repositories and how to work",
    ),
    task: AgentTaskSchema,
  })
  .describe("What nightmill gives an agent's container for one run (`$NIGHTMILL_TASK`)");
export type AgentTaskFile = z.infer<typeof AgentTaskFileSchema>;

const count = z.int().min(0);

/** `AgentEvent`, as one line of the container's output. Unknown fields make it an ordinary line. */
export const AgentEventSchema = z
  .discriminatedUnion("type", [
    z
      .strictObject({ type: z.literal("message"), text })
      .describe("What the agent says, such as its answer or what it does next"),
    z
      .strictObject({ type: z.literal("tool"), name, input: z.unknown() })
      .describe("A tool the agent uses, with its input"),
    z
      .strictObject({
        type: z.literal("usage"),
        model: name,
        inputTokens: count.describe("Input tokens not read from or written to the prompt cache"),
        outputTokens: count,
        cacheReadTokens: count.optional(),
        cacheWriteTokens: count.optional(),
        costMicroUsd: z
          .number()
          .min(0)
          .optional()
          .describe("What the agent counted itself; nightmill's egress proxy counts as well"),
      })
      .describe("Tokens the agent used, as it counts them"),
    z
      .strictObject({
        type: z.literal("result"),
        outcome: z.enum(["succeeded", "failed"]),
        summary: text,
      })
      .describe("The end of the work, with what was done or why it failed"),
    z.strictObject({ type: z.literal("log"), text }).describe("A note for the run's log"),
  ])
  .describe("One line of an agent's output: one of nightmill's events");

/**
 * The events of one line of an agent's output, or undefined when it is not one
 * of the contract's: such as a line its tools wrote, or the stored line of a run
 * from before the contract.
 */
export function parseContractLine(line: string): AgentEvent[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const parsed = AgentEventSchema.safeParse(value);
  return parsed.success ? [parsed.data as AgentEvent] : undefined;
}

export interface ContractRuntimeOptions {
  /** The image, pinned by digest. */
  image: string;
  /** What the task file names as the agent: the plugin, such as `claude-code`. */
  agent: string;
  /** The command that starts the agent in the image. */
  command: readonly string[];
  /** The home directory the runner gives the run. */
  home: string;
  /** The agent's settings, for the task file. Never credentials: the run checks see to it. */
  settings: Record<string, unknown>;
  /** Hosts the agent needs besides the model endpoint. Usually none. */
  egress?: readonly string[];
  /** Whether it can run this `<provider>/<model>`. Without it, any. */
  supports?: (model: string) => boolean;
  /**
   * Reads a line that is not one of the contract's. nightmill's agents read
   * the output of their CLIs of before, which the logs of older runs keep.
   * Without it, such a line is a log entry.
   */
  legacy?: (line: string) => AgentEvent[];
}

/** An agent run by the contract: the task in a file, the events from the output. */
export class ContractRuntime implements AgentRuntime {
  readonly image: string;
  readonly #options: ContractRuntimeOptions;
  readonly supports?: (model: string) => boolean;

  constructor(options: ContractRuntimeOptions) {
    this.#options = options;
    this.image = options.image;
    if (options.supports) this.supports = options.supports;
  }

  invocation(task: AgentTask): AgentInvocation {
    const { image, agent, command, home, settings, egress = [] } = this.#options;
    const path = posix.join(home, AGENT_TASK_FILE);
    // The organization's principles are not in the repository: files beside the task.
    const principles = task.organizationPrinciples.map(({ name: principle, text: body }) => ({
      path: posix.join(home, PRINCIPLES_DIRECTORY, `${principle}.md`),
      content: `${body.trim()}\n`,
    }));
    const brief = buildPrompt(
      task,
      principles.map(({ path: where }) => where),
    );
    const file: AgentTaskFile = { contract: AGENT_CONTRACT, agent, home, settings, brief, task };
    return {
      image,
      command: [...command],
      env: { [AGENT_TASK_VARIABLE]: path },
      files: [...principles, { path, content: `${JSON.stringify(file)}\n` }],
      egress: [...egress],
    };
  }

  parseLine(line: string): AgentEvent[] {
    const events = parseContractLine(line);
    if (events !== undefined) return events;
    if (this.#options.legacy) return this.#options.legacy(line);
    return line.trim() === "" ? [] : [{ type: "log", text: line }];
  }
}

/** The JSON Schemas of the contract, for agents in other languages; committed under `schemas/`. */
export function agentContractSchemas(): { task: object; event: object } {
  const schema = (of: z.ZodType, id: string, title: string) => ({
    $id: `https://nightmill.io/schemas/${id}`,
    title,
    ...z.toJSONSchema(of, { target: "draft-2020-12", io: "input" }),
  });
  return {
    task: schema(AgentTaskFileSchema, "agent-task.schema.json", "nightmill agent task, contract 1"),
    event: schema(AgentEventSchema, "agent-event.schema.json", "nightmill agent event, contract 1"),
  };
}
