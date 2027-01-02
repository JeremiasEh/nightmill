/**
 * The check contract: how nightmill runs a `check` stage's image, a scanner or
 * compliance tool that is not an agent.
 *
 * - nightmill writes the task to the path in `NIGHTMILL_TASK`, as for agents,
 *   and starts the stage's command (default `nightmill-check`) in the working
 *   copy, at the ticket's branch. What the check changes there is dropped.
 * - The check writes its findings to standard output, one JSON object per
 *   line, and ends with a `result`. Other lines are kept in the run's log.
 * - nightmill decides: the stage passes when no finding is as bad as the
 *   stage's `failOn`. A check that cannot do its work reports `failed`, which is
 *   not a finding: a person looks.
 *
 * The versioned JSON Schemas are in `schemas/check-task.schema.json` and
 * `schemas/check-event.schema.json`.
 */
import { posix } from "node:path";
import { z } from "zod";
import type { AgentInvocation } from "./agent.js";
import { AGENT_TASK_FILE, AGENT_TASK_VARIABLE } from "./harness.js";

export const CHECK_CONTRACT = 1;

/** How bad a finding is, the worst first. */
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

const text = z.string().max(100_000);
const name = z.string().min(1).max(200);

export const CheckTaskSchema = z
  .object({
    runId: name.describe("The run's id"),
    stage: name.describe("The check stage the run is for"),
    workspace: z.string().describe("The git working copy's absolute path, at the ticket's branch"),
    base: z
      .string()
      .describe(
        "The commit the ticket's work starts from: `git diff <base> HEAD` is the change to check",
      ),
    failOn: z
      .enum(["critical", "high", "medium", "low"])
      .describe("Findings this bad or worse fail the stage; a check may report all it finds"),
  })
  .describe("What a check looks at in one run");

export const CheckTaskFileSchema = z
  .object({
    contract: z.literal(CHECK_CONTRACT).describe("The contract's version"),
    kind: z.literal("check"),
    home: z.string().startsWith("/").describe("The run's home directory, which it may write"),
    settings: z
      .record(z.string(), z.unknown())
      .describe("The stage's settings (`with` in factory.yaml or the library)"),
    task: CheckTaskSchema,
  })
  .describe("What nightmill gives a check's container for one run (`$NIGHTMILL_TASK`)");
export type CheckTaskFile = z.infer<typeof CheckTaskFileSchema>;

export const CheckEventSchema = z
  .discriminatedUnion("type", [
    z
      .strictObject({
        type: z.literal("finding"),
        severity: z.enum(SEVERITIES),
        title: z.string().trim().min(1).max(500).describe("What is wrong, in one line"),
        path: z.string().min(1).max(500).optional().describe("The file, in the working copy"),
        line: z.int().positive().optional(),
        rule: z.string().min(1).max(200).optional().describe("The check's own name for the rule"),
        detail: text.optional().describe("Why it matters, and how to fix it"),
      })
      .describe("Something the check found"),
    z.strictObject({ type: z.literal("log"), text }).describe("A note for the run's log"),
    z
      .strictObject({
        type: z.literal("result"),
        outcome: z.enum(["succeeded", "failed"]),
        summary: text,
      })
      .describe(
        "The end: `succeeded` once it looked at everything, whatever it found; `failed` if it could not",
      ),
  ])
  .describe("One line of a check's output: one of nightmill's events");
export type CheckEvent = z.infer<typeof CheckEventSchema>;
export type Finding = Extract<CheckEvent, { type: "finding" }>;

/** The event of one line of a check's output, or undefined when it is not one of the contract's. */
export function parseCheckLine(line: string): CheckEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = CheckEventSchema.safeParse(JSON.parse(trimmed));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** How a check's image is started for one run. */
export function checkInvocation(input: {
  image: string;
  command: readonly string[];
  home: string;
  settings: Record<string, unknown>;
  task: z.infer<typeof CheckTaskSchema>;
}): AgentInvocation {
  const path = posix.join(input.home, AGENT_TASK_FILE);
  const file: CheckTaskFile = {
    contract: CHECK_CONTRACT,
    kind: "check",
    home: input.home,
    settings: input.settings,
    task: input.task,
  };
  return {
    image: input.image,
    command: [...input.command],
    env: { [AGENT_TASK_VARIABLE]: path },
    files: [{ path, content: `${JSON.stringify(file)}\n` }],
    egress: [],
  };
}

/** Whether a finding is as bad as `failOn`, or worse. */
export function fails(severity: Severity, failOn: Exclude<Severity, "info">): boolean {
  return SEVERITIES.indexOf(severity) <= SEVERITIES.indexOf(failOn);
}

/** The JSON Schemas of the contract, committed under `schemas/`. */
export function checkContractSchemas(): { task: object; event: object } {
  const schema = (of: z.ZodType, id: string, title: string) => ({
    $id: `https://nightmill.io/schemas/${id}`,
    title,
    ...z.toJSONSchema(of, { target: "draft-2020-12", io: "input" }),
  });
  return {
    task: schema(CheckTaskFileSchema, "check-task.schema.json", "nightmill check task, contract 1"),
    event: schema(CheckEventSchema, "check-event.schema.json", "nightmill check event, contract 1"),
  };
}
