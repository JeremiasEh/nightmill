/**
 * The schema of `factory.yaml`, the pipeline definition of a project.
 *
 * This Zod schema is the single source of truth: it validates files, provides
 * the input types, and generates the published JSON Schema for editors. Rules
 * that span several fields (for example "a model alias must be defined under
 * `models`") are checks in `superRefine`; JSON Schema cannot express them, so
 * editors only show them once nightmill validates the file.
 */

import { z } from "zod";
import { GATE_MODES } from "../domain.js";
import { type Condition, looksAtChange } from "../flow/condition.js";
import { parseRule } from "./architecture-rules.js";
import { BUILTIN_PROMPT_NAMES } from "./builtin-flows.js";
import {
  BUILTIN_CHECK_NAMES,
  BUILTIN_STAGE_NAMES,
  type BuiltinCheck,
  type BuiltinStage,
  builtinCheckImage,
  isBuiltinCheck,
} from "./builtin-stages.js";
import { deliversDocuments } from "./documents.js";
import { AUTO_APPROVE, DEFAULT_RISK, MERGE_METHODS, RISK_LEVELS } from "./risk.js";
import { isTimeZone, scheduleProblem } from "./schedule.js";
import { PULL_REQUEST_EVENTS } from "./trigger.js";

export const FACTORY_SCHEMA_ID =
  "https://raw.githubusercontent.com/JeremiasEh/nightmill/main/schemas/factory.schema.json";

const NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MODEL_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\/\S+$/;

/** Lower-case name with dashes, used for stages, environments, agents, model aliases, tools. */
const Name = z
  .string()
  .regex(NAME_PATTERN, "must be lower case letters, digits and single dashes, e.g. `code-review`");

/** A concrete model: `<provider>/<model>`, e.g. `anthropic/claude-sonnet` or `ollama/qwen-coder`. */
const ModelId = z
  .string()
  .regex(MODEL_PATTERN, "must be `<provider>/<model>`, e.g. `anthropic/claude-sonnet`")
  .meta({ description: "A concrete model as `<provider>/<model>`." });

const ModelRef = z
  .union([Name, ModelId])
  .meta({ description: "An alias from `models` or a concrete model as `<provider>/<model>`." });

const GateModeSchema = z.enum(GATE_MODES).meta({
  description:
    "What happens after the stage. `auto`: continue when all checks pass. " +
    "`review`: wait for approval by an approver. `manual`: a human does the stage; " +
    "nightmill only records it. Default: `review`.",
});

const Principal = z
  .string()
  .regex(/^(role|group|user):\S+$/, "must be `role:<name>`, `group:<name>` or `user:<name>`")
  .meta({ description: "Who may approve: `role:<name>`, `group:<name>` or `user:<name>`." });

const Approvers = z
  .array(Principal)
  .min(1)
  .meta({ description: "Who may decide the gate. Only for `review` and `manual` gates." });

const NetworkProfiles = z.union([Name, z.array(Name).min(1)]).meta({
  description:
    "Network profiles the stage may use. Without this, the sandbox has no network access.",
});

const Sandbox = z
  .object({
    dockerfile: z
      .string()
      .regex(
        /^repo:\/\/[^/\s]+(\/[^/\s]+)+$/,
        "must be `repo://<directory>/<file>`, in a directory of its own",
      )
      .meta({
        description:
          "Dockerfile of the image that agents work in, as `repo://<path>`. It starts with " +
          "`ARG NIGHTMILL_AGENT` and builds on that image. Its directory is the build context.",
      }),
    network: z
      .union([Name, z.array(Name).min(1)])
      .optional()
      .meta({
        description: "Network profiles the build may use. Without this, it has no network access.",
      }),
  })
  .strict()
  .meta({ description: "The tools agents find in their sandbox, besides the agent's own." });

/** A deployment or release by the repository's own CI/CD, which nightmill starts and follows. */
const Pipeline = z
  .object({
    workflow: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .meta({
        description:
          "Which pipeline: on GitHub the workflow's file in `.github/workflows`, such as `deploy.yml` " +
          "(it needs `on: workflow_dispatch`); on Bitbucket a custom pipeline of " +
          "`bitbucket-pipelines.yml`. Leave it out on GitLab, which runs the pipeline of `ref`.",
      }),
    ref: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._/-]+$/, "must be `branch`, `default` or a branch or tag name")
      .optional()
      .meta({
        description:
          "Where it runs: `branch`, the ticket's branch (default); `default`, the repository's " +
          "default branch, such as after a merge or for a release; or a branch or tag by name.",
      }),
    inputs: z
      .record(
        z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/, "must be a name such as `environment`"),
        z.string().max(1000),
      )
      .optional()
      .meta({
        description:
          "Inputs (GitHub) or variables (GitLab, Bitbucket). `<ticket>`, `<branch>`, `<commit>` and " +
          "`<environment>` stand for the ticket, its branch, the commit and the environment.",
      }),
    timeout: z.int().min(1).max(720).optional().meta({
      description: "Minutes to wait for it before the deployment counts as failed. Default: 60.",
    }),
  })
  .strict();

const StatusNames = z.array(z.string().trim().min(1).max(100)).min(1).max(20);

/** An approval by an issue's status in Jira, Cloud or Data Center. */
const JiraApproval = z
  .object({
    url: z
      .string()
      .max(2000)
      .regex(
        /^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/,
        "must be an address such as https://acme.example.com",
      )
      .meta({ description: "The Jira site, such as `https://acme.atlassian.net`." }),
    email: z
      .string()
      .max(200)
      .regex(/^[^\s@]+@[^\s@]+$/, "an e-mail address")
      .optional()
      .meta({
        description:
          "The account's e-mail address, for Jira Cloud. Leave it out for a personal access token " +
          "of Jira Data Center.",
      }),
    project: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,49}$/, "a Jira project key, such as `CAB`")
      .meta({ description: "The project the issue is opened in." }),
    issueType: z.string().trim().min(1).max(100).optional().meta({
      description: "Its issue type. Default: `Task`.",
    }),
    approved: StatusNames.meta({
      description: "Statuses that approve, such as `[Approved]`.",
    }),
    rejected: StatusNames.meta({
      description:
        "Statuses that reject, such as `[Declined]`. The issue's last comment is the reason.",
    }),
    fields: z.record(z.string().max(100), z.unknown()).optional().meta({
      description:
        "More fields of the new issue, as Jira's API takes them, such as `{ priority: { name: High } }`.",
    }),
  })
  .strict();

/** An approval by a change request in ServiceNow. */
const ServiceNowApproval = z
  .object({
    url: z
      .string()
      .max(2000)
      .regex(
        /^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/,
        "must be an address such as https://acme.example.com",
      )
      .meta({ description: "The instance, such as `https://acme.service-now.com`." }),
    user: z.string().trim().min(1).max(200).optional().meta({
      description: "The user nightmill signs in as; leave it out for an OAuth token.",
    }),
    fields: z.record(z.string().max(100), z.string().max(4000)).optional().meta({
      description:
        "More fields of the change request, such as `{ type: normal, assignment_group: CAB }`.",
    }),
  })
  .strict();

const Environment = z
  .object({
    gate: GateModeSchema.optional(),
    approvers: Approvers.optional(),
    command: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({
        description:
          "Shell script that deploys the ticket's branch to the environment, run in the project's " +
          "sandbox. Without it (and without `check`), a human deploys and approves.",
      }),
    check: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({
        description:
          "Shell script run after `command`, such as smoke tests against the environment; " +
          "the deployment counts only if it exits with 0.",
      }),
    canary: z
      .object({
        command: z
          .string()
          .trim()
          .min(1)
          .meta({
            description:
              "Shell script that deploys the ticket's branch to a part of the environment first, " +
              "such as 10% of the traffic or one instance.",
          }),
        check: z
          .string()
          .trim()
          .min(1)
          .meta({
            description:
              "Shell script run again and again while the canary is watched, such as a health or " +
              "error-rate query; the first time it fails, the rollout stops.",
          }),
        watch: z
          .int()
          .min(1)
          .max(120)
          .meta({
            description:
              "Minutes to watch the canary before `command` rolls out to all of the environment. " +
              "The whole deployment has to fit into the run's time limit.",
          }),
        every: z.int().min(10).max(3600).optional().meta({
          description: "Seconds between two runs of `check`. Default: 60.",
        }),
      })
      .strict()
      .optional()
      .meta({
        description:
          "Deploy to a part of the environment first and watch it, before `command` deploys to all " +
          "of it. Needs `command`.",
      }),
    after: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(10)])
      .optional()
      .meta({
        description:
          "Shell scripts run once the deployment and its `check` succeeded, in their order, such " +
          "as purging a cache or announcing the release. If one fails, the run fails, but nothing " +
          "is rolled back.",
      }),
    rollback: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({
        description:
          "Shell script run when the canary, `command` or `check` fails, to bring the environment " +
          "back to what it was. Needs `command`.",
      }),
    network: NetworkProfiles.optional().meta({
      description: "Network profiles the scripts may use, besides the stage's.",
    }),
    pipeline: Pipeline.optional().meta({
      description:
        "Deploy with the repository's own CI/CD instead of scripts in nightmill's sandbox: " +
        "nightmill starts the pipeline, follows it and counts the deployment once it succeeded. " +
        "The credentials stay in the CI, with its own protection rules. Not with the scripts.",
    }),
    url: z
      .string()
      .trim()
      .regex(
        /^https?:\/\/[^\s<>]*(<ticket>[^\s<>]*)*$/,
        "must be an http(s) address; `<ticket>` is the only placeholder",
      )
      .optional()
      .meta({
        description:
          "Where the deployed ticket can be looked at, such as `https://<ticket>.preview.example.com`; " +
          "`<ticket>` stands for the ticket, as in its branch. Shown to reviewers once it is deployed.",
      }),
  })
  .strict();

const AgentReview = z
  .object({
    agent: Name.optional().meta({ description: "Default: the stage's agent." }),
    model: ModelRef.optional().meta({
      description: "Default: the stage's model. Another one sees other things.",
    }),
    prompt: z
      .string()
      .regex(/^repo:\/\/\S+$/, "must be `repo://<path>`")
      .optional()
      .meta({ description: "What to look for, as `repo://<path>` in the repository." }),
    network: NetworkProfiles.optional(),
    rounds: z.int().min(0).max(5).optional().meta({
      description:
        "How often the review may send the work back before a human looks at it. Default: 1.",
    }),
  })
  .strict();

/** A file a stage writes, such as `docs/stories/<ticket>.md`. */
const DeliveredPath = z
  .string()
  .max(200)
  .refine(
    (path) =>
      /^[A-Za-z0-9_.<>/-]+$/.test(path) &&
      !path.startsWith("/") &&
      !path
        .replace(/\/$/, "")
        .split("/")
        .some((part) => part === "" || part === "." || part === "..") &&
      path.replaceAll("<ticket>", "").search(/[<>]/) === -1,
    "must be a file in the repository, such as `docs/stories/<ticket>.md`, or a folder ending in `/`; `<ticket>` is the only placeholder",
  );

/** Whether a stage runs: data, never code. Every field has to hold. */
/** `<from> -> <to>`, with `start` and `end` for the ends of the flow. */
const NODE = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const END_OF_EDGE = String.raw`(${NODE}|\[\s*${NODE}(?:\s*,\s*${NODE})+\s*\])`;
export const EDGE_PATTERN = new RegExp(
  String.raw`^\s*${END_OF_EDGE}\s*(?:->|→)\s*${END_OF_EDGE}\s*$`,
);

const EDGE_MESSAGE =
  "write it as `<from> -> <to>`, with `[a, b]` for stages side by side, or as `{ from, to, on, when, join }`";

/** An edge as `factory.yaml` writes it, with the stages at each end as lists. */
export interface EdgeEnds {
  from: string[];
  to: string[];
  on: "passed" | "failed";
  join?: "all" | "any" | undefined;
  when?: Condition | undefined;
}

/** The ends of an edge that passed validation. */
export function edgeEnds(edge: z.output<typeof EdgeInput>): EdgeEnds {
  const names = (end: string | readonly string[]) =>
    typeof end === "string"
      ? end
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((name) => name.trim())
      : [...end];
  if (typeof edge === "string") {
    const [, from = "", to = ""] = EDGE_PATTERN.exec(edge) ?? [];
    return { from: names(from), to: names(to), on: "passed" };
  }
  return {
    from: names(edge.from),
    to: names(edge.to),
    on: edge.on ?? "passed",
    ...(edge.join !== undefined && { join: edge.join }),
    ...(edge.when !== undefined && { when: edge.when }),
  };
}

const Stages = z.array(Name).min(2).max(10);

/** A flow of the organization's: its stages and the ways between them, as `factory.yaml` writes them. */
export const FlowDefinition = z
  .object({
    stages: z.record(
      Name,
      z.lazy(() => StageInput),
    ),
    edges: z.lazy(() => z.array(EdgeInput)).optional(),
  })
  .strict();

/** A flow: of the organization's, pinned or not, or the project's own `stages`. */
export const FLOW_REF =
  /^(own|(org|nightmill):\/\/([a-z0-9][a-z0-9-]{0,62}(?:\/[a-z0-9][a-z0-9-]{0,62})?)(?:@([1-9][0-9]{0,5}))?)$/;
const FlowRef = z
  .string()
  .regex(
    FLOW_REF,
    "`own`, `org://<name>` for one of your organization's, or `nightmill://<name>` for one of nightmill's, with `@<version>` to pin one",
  );

const EdgeInput = z.union(
  [
    z.string().regex(EDGE_PATTERN, { error: EDGE_MESSAGE }),
    z
      .object({
        from: z.union([Name, Stages]).meta({
          description: "A stage, `start`, or stages side by side, which it waits for.",
        }),
        to: z.union([Name, Stages]).meta({
          description: "A stage, `end`, or stages that run side by side.",
        }),
        join: z.enum(["all", "any"]).optional().meta({
          description:
            "From stages side by side: go on once `all` of them passed (default), or `any` one.",
        }),
        on: z.enum(["passed", "failed"]).optional().meta({
          description:
            "`passed` (default): where the ticket goes on; `failed`: where failed work goes back to.",
        }),
        when: z
          .lazy(() => ConditionInput)
          .optional()
          .meta({
            description:
              "Taken only where it holds; of a stage's ways, the first that holds, or is not known.",
          }),
      })
      .strict(),
  ],
  { error: EDGE_MESSAGE },
);

const ConditionInput: z.ZodType<Condition> = z.lazy(() =>
  z
    .object({
      paths: z.array(z.string().min(1).max(200)).min(1).max(50).optional().meta({
        description: "Some changed file matches one of these paths or globs.",
      }),
      labels: z.array(z.string().min(1).max(100)).min(1).max(50).optional().meta({
        description: "The ticket has one of these labels; case does not matter.",
      }),
      risk: z
        .object({ atLeast: z.enum(RISK_LEVELS).optional(), atMost: z.enum(RISK_LEVELS).optional() })
        .strict()
        .optional()
        .meta({ description: "The rated risk of the change is within these bounds." }),
      any: z.array(ConditionInput).min(1).max(20).optional().meta({
        description: "At least one of these holds.",
      }),
      all: z.array(ConditionInput).min(1).max(20).optional().meta({
        description: "All of these hold.",
      }),
      not: ConditionInput.optional().meta({ description: "This does not hold." }),
    })
    .strict(),
);

/** What `uses` may say. */
const USES_MESSAGE = `one of nightmill's built-in stages (${[...BUILTIN_STAGE_NAMES, ...BUILTIN_CHECK_NAMES].join(", ")}), or \`org://<name>\` for one of your organization's library, \`org://<name>@<version>\` for one of its versions, \`org://<pack>/<name>\` for one of a stage pack`;

export const StageInput = z
  .object({
    description: z.string().optional(),
    agent: Name.optional().meta({
      description: "The agent role that does this stage, e.g. `developer` or `architect`.",
    }),
    model: ModelRef.optional().meta({
      description:
        "Model for the agent. Default: the agent's model, as the company sets it, else `models.default`.",
    }),
    prompt: z
      .string()
      .regex(
        new RegExp(`^(repo://\\S+|nightmill://(${BUILTIN_PROMPT_NAMES.join("|")}))$`),
        `must be \`repo://<path>\`, or one of nightmill's prompts: ${BUILTIN_PROMPT_NAMES.map((name) => `\`nightmill://${name}\``).join(", ")}`,
      )
      .optional()
      .meta({
        description:
          "Prompt for the agent, as `repo://<path>` in the repository, or one of nightmill's: `nightmill://story`, `nightmill://architecture`.",
      }),
    agentReview: z
      .union([z.literal(true), AgentReview])
      .optional()
      .meta({
        description:
          "A second agent reviews the pull request before its gate. `true`, or its settings.",
      }),
    gate: GateModeSchema.optional(),
    gateKind: z
      .enum(["requirements", "architecture", "code", "verification"])
      .optional()
      .meta({
        description:
          "What its gate decides about, for who may decide it. Only a stage that `delivers` " +
          "documents (`requirements` or `architecture`) or a `manual` stage can name it; a " +
          "stage that may change code is always `code`.",
      }),
    autoApprove: z.literal(false).optional().meta({
      description: "`false`: a human has to approve this stage, whatever `risk.autoApprove` says.",
    }),
    approvals: z
      .int()
      .min(1)
      .max(5)
      .optional()
      .meta({
        description:
          "An `approval` stage: how many different people approve. From 2 on, the four-eyes " +
          "principle: nobody who worked on the change by hand counts, and it never passes by " +
          "itself. Default: 1.",
      }),
    delivers: z
      .union([DeliveredPath, z.array(DeliveredPath).min(1).max(10)])
      .optional()
      .meta({
        description:
          "Documents the stage writes instead of code, as files in the repository, such as " +
          "`docs/stories/<ticket>.md`, or folders ending in `/`, such as `architecture/`. It may " +
          "change only these; later stages are told to read them.",
      }),
    questions: z
      .literal(true)
      .optional()
      .meta({
        description:
          "`true`: if the ticket leaves a decision open, the agent may ask before it works, " +
          "with the answers it suggests. A human answers, and the stage runs again.",
      }),
    verifies: z
      .literal(true)
      .optional()
      .meta({
        description:
          "`true`: the agent checks the work of the earlier stages against the acceptance criteria " +
          "and changes nothing. What is not met goes back to the last agent stage before it.",
      }),
    uses: z
      .union(
        [
          z.enum([...BUILTIN_STAGE_NAMES, ...BUILTIN_CHECK_NAMES] as [
            BuiltinStage | BuiltinCheck,
            ...(BuiltinStage | BuiltinCheck)[],
          ]),
          z
            .string()
            .regex(
              /^org:\/\/[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?(@[1-9][0-9]{0,5})?$/,
              {
                error: USES_MESSAGE,
              },
            ),
        ],
        { error: USES_MESSAGE },
      )
      .optional()
      .meta({
        description:
          "One of nightmill's built-in stages: the agent checks the earlier stages' work for one " +
          "concern, with nightmill's instructions, changes nothing, and sends back what has to be " +
          "fixed, as a stage that `verifies` does. Or `org://<name>`: a stage of your " +
          "organization's library, with all its settings.",
      }),
    approvers: Approvers.optional(),
    mcp: z
      .array(Name)
      .min(1)
      .optional()
      .meta({ description: "MCP servers the agent may use, of those the project is given." }),
    network: NetworkProfiles.optional(),
    suites: z
      .array(Name)
      .min(1)
      .optional()
      .meta({ description: "Test suites to run, e.g. `unit`, `integration`, `e2e`." }),
    environments: z
      .record(Name, Environment)
      .optional()
      .meta({ description: "Deployment environments in rollout order, each with its own gate." }),
    with: z
      .record(z.string(), z.unknown())
      .optional()
      .meta({ description: "Settings for the plugin that runs this stage." }),
    kind: z
      .enum(["merge", "notify", "risk", "approval", "review", "check", "external"])
      .optional()
      .meta({
        description:
          "A stage that is none of the kinds the other fields define: `check` runs a container " +
          "image that looks at the change and reports findings, such as a scanner; `merge` merges the " +
          "ticket's pull request (by itself where `risk.autoMerge` lets it, else a person does), " +
          "and the stages after it run once it is merged; `notify` tells channels that the " +
          "ticket got there, and goes on at once; `review` has an agent review the work so " +
          "far, and sends it back with the comments; `risk` rates the risk of the change so far; " +
          "`approval` waits until people approve, or passes by itself where `risk.autoApprove` " +
          "lets the rated risk pass.",
      }),
    onFail: z
      .object({
        sendBackTo: Name.optional().meta({
          description: "The agent stage before it that gets the work back. Default: the last one.",
        }),
        block: z.literal(true).optional().meta({
          description: "No stage gets the work back: a person decides.",
        }),
        rounds: z
          .int()
          .min(0)
          .max(5)
          .optional()
          .meta({
            description:
              "How often it may send the work back before a person decides, within the " +
              "instance's `orchestrator` limits.",
          }),
      })
      .strict()
      .optional()
      .meta({
        description:
          "What happens when the stage fails: its tests fail, its check finds problems, or people " +
          "reject at it.",
      }),
    limits: z
      .object({
        timeout: z.int().min(1).max(720).optional().meta({
          description: "Minutes a run of the stage may take, within the instance's run timeout.",
        }),
      })
      .strict()
      .optional()
      .meta({ description: "Limits of the stage's runs; only stricter than the instance's." }),
    when: ConditionInput.optional().meta({
      description:
        "Whether the stage runs: by the changed files (`paths`), the ticket's `labels` and the " +
        "rated `risk`, combined with `any`, `all` and `not`. Otherwise it is skipped, with why. " +
        "Where a fact is not known, the stage runs.",
    }),
    rounds: z
      .int()
      .min(0)
      .max(5)
      .optional()
      .meta({
        description:
          "For `kind: review`: how often it may send the work back before a person looks at it. " +
          "Default: 1.",
      }),
    to: z
      .union([Name, z.array(Name).min(1)])
      .optional()
      .meta({
        description:
          "For `kind: notify`: the notification channels to tell, as `notifications` in " +
          "nightmill.yaml names them.",
      }),
    message: z.string().trim().min(1).max(500).optional().meta({
      description: "For `kind: notify`: what it says. Without it, where the ticket is.",
    }),
    image: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9.:_/-]*@sha256:[0-9a-f]{64}$/,
        "must be an image pinned by its digest: `<registry>/<name>@sha256:<digest>`",
      )
      .optional()
      .meta({
        description:
          "For `kind: check`: the image that checks, pinned by its digest, such as " +
          "`ghcr.io/acme/scanner@sha256:…`. It keeps to nightmill's check contract.",
      }),
    command: z.array(z.string().min(1).max(1000)).min(1).max(50).optional().meta({
      description: "For `kind: check`: what runs in the image. Default: `nightmill-check`.",
    }),
    url: z
      .string()
      .max(2000)
      .regex(/^https:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/, "must be an address starting with https://")
      .optional()
      .meta({
        description:
          "For `kind: external`: where nightmill sends the signed request, `https://…`. " +
          "Or `pipeline`, `jira` or `servicenow` instead.",
      }),
    secret: z
      .string()
      .regex(/^[a-z0-9_]{1,63}$/, "lowercase letters, digits and `_`")
      .optional()
      .meta({
        description:
          "For `kind: external`: the secret that signs the request and the answer, or the " +
          "credentials for Jira or ServiceNow: `stages_<secret>` under Settings → Secrets.",
      }),
    pipeline: Pipeline.optional().meta({
      description:
        "For `kind: external`: nightmill starts a pipeline of the repository's CI/CD whose job " +
        "waits for an environment's reviewers, such as GitHub Environments or GitLab's protected " +
        "environments; succeeded approves, failed rejects.",
    }),
    jira: JiraApproval.optional().meta({
      description:
        "For `kind: external`: nightmill opens an issue in Jira and waits for its status. " +
        "The `secret` is the API token.",
    }),
    servicenow: ServiceNowApproval.optional().meta({
      description:
        "For `kind: external`: nightmill opens a change request in ServiceNow and waits for " +
        "its approval. The `secret` is the password, or a token without `user`.",
    }),
    answerWithin: z
      .number()
      .int()
      .min(1)
      .max(720)
      .optional()
      .meta({
        description:
          "For `kind: external`: hours to wait for the answer, after which a person looks. " +
          "Default: 72.",
      }),
    failOn: z
      .enum(["critical", "high", "medium", "low"])
      .optional()
      .meta({
        description:
          "For `kind: check`: findings this bad or worse fail it, and the work goes back. " +
          "Default: `high`.",
      }),
  })
  .strict()
  .meta({
    description:
      "A pipeline stage. Exactly one of `agent`, `suites`, `environments` or `kind` defines what " +
      "it does; a `manual` stage has none of them.",
  });

const Suite = z
  .object({
    description: z.string().optional(),
    command: z.string().trim().min(1).meta({
      description: "Shell script, run at the ticket's branch; the suite passes if it exits with 0.",
    }),
    network: NetworkProfiles.optional(),
    recordings: z
      .string()
      .regex(
        /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/-]+$/,
        "must be a folder in the repository, such as `test-results`",
      )
      .optional()
      .meta({
        description:
          "A folder the suite writes videos and screenshots to, such as Playwright's `test-results`: " +
          "nightmill keeps those (WebM, MP4, PNG, JPEG, GIF) and shows them on the review page, also when the suite fails.",
      }),
    hidden: z
      .boolean()
      .optional()
      .meta({
        description:
          "A protected acceptance suite: no agent gets its output, only that it failed. Keep its tests in a " +
          "repository hidden from agents (`hidden: true` among the project's repositories). A stage runs only " +
          "hidden suites or none.",
      }),
  })
  .strict()
  .meta({ description: "A test suite." });

const Pattern = z.string().regex(/^[^\s\\]+$/, "must be a name or a pattern such as `release/*`");

const Trigger = z
  .object({
    schedule: z
      .string()
      .optional()
      .meta({
        description:
          "When the task is due, as five cron fields: minute, hour, day of month, month, day of " +
          'week. `"0 6 * * 1"` is every Monday at 6:00.',
      }),
    timeZone: z.string().optional().meta({
      description: "Time zone of the schedule, e.g. `Europe/Berlin`. Default: `UTC`.",
    }),
    push: z.literal(true).optional().meta({
      description: "When the default branch has new commits.",
    }),
    tag: Pattern.optional().meta({
      description: "When there is a new tag with this name or pattern, e.g. `v*`.",
    }),
    alert: z
      .literal(true)
      .optional()
      .meta({
        description:
          "When an error tracker or monitoring system reports a problem, such as Sentry or " +
          "Alertmanager. One open ticket per problem.",
      }),
    readiness: z
      .literal(true)
      .optional()
      .meta({
        description:
          "When an administrator makes tickets of what nightmill's readiness check found, such " +
          "as missing tests or CI. One ticket per finding.",
      }),
    followUps: z
      .literal(true)
      .optional()
      .meta({
        description:
          "When someone starts work that an agent proposed while on another ticket: what it " +
          "noticed but left alone, as out of scope. With such a task, agents propose follow-ups.",
      }),
    pullRequest: z
      .enum(PULL_REQUEST_EVENTS)
      .optional()
      .meta({
        description:
          "When something happens to a pull request. `opened`: once for each. `updated`: also for " +
          "new commits. `checks-failed`: when its checks are through and one has failed. An agent " +
          "works on that pull request. Never for forks.",
      }),
    authors: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .meta({
        description:
          "Whose pull requests count, e.g. `renovate[bot]`. Required with `pullRequest`; " +
          '`"*"` is everyone who can push a branch.',
      }),
    branches: z
      .union([Pattern, z.array(Pattern).min(1)])
      .optional()
      .meta({ description: "Only pull requests from these branches, e.g. `release/*`." }),
  })
  .strict()
  .meta({
    description:
      "What starts the task: one of `schedule`, `push`, `tag`, `pullRequest`, `alert`, `readiness` or `followUps`.",
  });

export const TaskInput = z
  .object({
    description: z.string().min(1).max(150).optional().meta({
      description: "What the task is for, in a few words. Titles of its pull requests use it.",
    }),
    on: Trigger,
    command: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({
        description:
          "Shell script to run in the project's sandbox instead of an agent. Fails if a command in " +
          "it does. Changes nothing in the repository.",
      }),
    pipeline: Pipeline.optional().meta({
      description:
        "Start a pipeline of the repository's own CI/CD instead, such as a release, and follow it. " +
        "`ref` defaults to `default`, the default branch.",
    }),
    agent: StageInput.shape.agent,
    model: StageInput.shape.model,
    prompt: StageInput.shape.prompt,
    learn: z
      .literal(true)
      .optional()
      .meta({
        description:
          "The agent gets the reasons why work was sent back since the last time, and proposes " +
          "better `principles`. Does not start if there are none. Needs no `prompt`.",
      }),
    agentReview: StageInput.shape.agentReview,
    gate: z
      .enum(["auto", "review"])
      .optional()
      .meta({
        description:
          "What happens once there is a pull request. `review`: wait for approval. " +
          "`auto`: the task is done. Default: `review`.",
      }),
    autoApprove: StageInput.shape.autoApprove,
    approvers: Approvers.optional(),
    network: NetworkProfiles.optional(),
  })
  .strict()
  .meta({ description: "Work that nightmill starts by itself, again and again." });

const PathPattern = z
  .string()
  .regex(/^(?!\/)\S+$/, "must be a path or glob in the repository, such as `src/auth/**`");

const RiskAssessment = z
  .object({
    agent: Name.optional().meta({ description: "Default: the stage's agent." }),
    model: ModelRef.optional().meta({
      description: "Default: the agent's model, else the stage's. A small one is often enough.",
    }),
    prompt: z
      .string()
      .regex(/^repo:\/\/\S+$/, "must be `repo://<path>`")
      .optional()
      .meta({ description: "What counts as risky here, as `repo://<path>` in the repository." }),
  })
  .strict();

export const RiskInput = z
  .object({
    assess: z
      .union([z.enum(["rules", "agent"]), RiskAssessment])
      .optional()
      .meta({
        description:
          "Who rates changes. `rules`: fixed rules, by the names of files and the size. `agent`, " +
          "or its settings: an agent that reads the change. Default: `rules`.",
      }),
    autoApprove: z
      .enum(AUTO_APPROVE)
      .optional()
      .meta({
        description:
          "Up to this risk, nightmill approves changes by itself, also at `review` gates. " +
          "High risk always waits for a human. Default: `none`.",
      }),
    autoMerge: z
      .boolean()
      .optional()
      .meta({
        description:
          "Whether nightmill merges a pull request of its own once it has passed the last gate " +
          "without a human. It waits for the checks first. Default: `false`.",
      }),
    requireChecks: z
      .boolean()
      .optional()
      .meta({
        description:
          "Whether `autoMerge` needs at least one check on the pull request. `false` also merges " +
          "where there are none. Failed checks always stop it. Default: `true`.",
      }),
    mergeMethod: z
      .enum(MERGE_METHODS)
      .optional()
      .meta({ description: "How `autoMerge` merges. Default: `merge`." }),
    critical: z.array(PathPattern).min(1).optional().meta({
      description: "Paths that are always of high risk, e.g. `src/payments/**`.",
    }),
    labels: z
      .record(z.string().trim().min(1).max(50), z.enum(["medium", "high"]))
      .optional()
      .meta({
        description:
          "Labels of tickets that make their changes at least this risky, e.g. `security: high`. " +
          "Whatever the rules or an agent say; a label never lowers the risk.",
      }),
    harmless: z
      .array(PathPattern)
      .optional()
      .meta({
        description:
          "Paths that do not count, unless they are critical. " +
          `Default: ${DEFAULT_RISK.harmless.map((path) => `\`${path}\``).join(", ")}.`,
      }),
    maxLines: z
      .int()
      .min(1)
      .optional()
      .meta({
        description: `More changed lines than this are of medium risk. Default: ${DEFAULT_RISK.maxLines}.`,
      }),
    approvers: Approvers.optional().meta({
      description: "Who decides about changes of high risk, in place of the gate's approvers.",
    }),
  })
  .strict()
  .meta({
    description:
      "nightmill rates the risk of every change. With this section, even `{}`, `auto` gates wait " +
      "for a review if it is too high.",
  });

export const FactoryInput = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1).meta({ description: "Version of the factory.yaml format." }),
    extends: z
      .string()
      .regex(/^org:\/\/[a-z0-9]+(-[a-z0-9]+)*$/, "must be `org://<name>`")
      .optional()
      .meta({ description: "Organization defaults to inherit, e.g. `org://defaults`." }),
    models: z
      .record(Name, ModelId)
      .optional()
      .meta({ description: "Model aliases. `default` is used by agent stages without `model`." }),
    sandbox: Sandbox.optional(),
    risk: RiskInput.optional(),
    architecture: z
      .object({
        rules: z
          .array(
            z
              .object({
                deny: z
                  .string()
                  .refine(
                    (text) => parseRule(text) !== undefined,
                    "must be `<from> -> <to>`, each an element's name with `*` and `**`, `kind:<kind>` or `#<tag>`",
                  )
                  .meta({
                    description:
                      "A relation the model must not have, such as `shop.web -> shop.db`, " +
                      "`*.web -> kind:database` or `** -> #legacy`. In a name, `*` stands for " +
                      "one part and `**` for any number of them.",
                  }),
                because: z.string().trim().min(1).max(300).meta({
                  description: "Why, for the agents and the reviewers.",
                }),
              })
              .strict(),
          )
          .min(1)
          .max(50),
      })
      .strict()
      .optional()
      .meta({
        description:
          "Rules for the LikeC4 architecture model in the repository, checked on the review page " +
          "and by verification stages.",
      }),
    stages: z.record(Name, StageInput).meta({
      description:
        "The pipeline. Stages run in the order they are listed, unless `edges` says otherwise.",
    }),
    edges: z
      .array(EdgeInput)
      .min(1)
      .max(200)
      .optional()
      .meta({
        description:
          "The ways between the stages, where they are not one after the other: `<from> -> <to>`, " +
          "or `{ from, to, on, when }`. `start` and `end` are the ends of the flow. A stage with no " +
          "way on, or only ways with a `when`, goes on to the next one listed.",
      }),
    flows: z
      .object({
        default: FlowRef.optional().meta({
          description:
            "The flow of the project's tickets: `org://<name>` of the organization's flows, `nightmill://<name>` of nightmill's, " +
            "`@<version>` to pin one, or `own` for the project's `stages`. Default: `own`.",
        }),
        rules: z
          .array(
            z
              .object({
                when: ConditionInput.meta({
                  description: "On the ticket's labels: what is known of it when it starts.",
                }),
                flow: FlowRef,
              })
              .strict(),
          )
          .min(1)
          .max(50)
          .optional()
          .meta({ description: "The first rule whose `when` holds gives a ticket its flow." }),
        agent: Name.optional().meta({
          description:
            "The agent that does the work of nightmill's flows (`nightmill://…`). Default: the first of the instance's agents.",
        }),
      })
      .strict()
      .optional()
      .meta({ description: "Which flow each ticket gets; see Flows in the docs." }),
    tasks: z.record(Name, TaskInput).optional().meta({
      description: "Work that nightmill starts by itself, such as updating dependencies.",
    }),
    principles: z
      .array(
        z
          .string()
          .regex(/^(repo|org):\/\/\S+$/, "must be `repo://<path or glob>` or `org://<name>`"),
      )
      .optional()
      .meta({
        description: "Guidelines given to every agent, e.g. `repo://docs/principles/*.md`.",
      }),
    suites: z.record(Name, Suite).optional().meta({
      description:
        "Test suites that `suites` of a stage name: a shell script each, run in the project's sandbox.",
    }),
    history: z
      .int()
      .min(1)
      .max(100_000)
      .optional()
      .meta({
        description:
          "How many commits of history each run gets, for large repositories: a shallow " +
          "workspace starts faster. Without this, runs get the whole history. Runs that resolve " +
          "a merge conflict get as much as they need for it.",
      }),
    evidence: z
      .object({
        comment: z
          .boolean()
          .optional()
          .meta({
            description:
              "When a ticket is done, post its signed evidence package to its change request as a comment. " +
              "It shows the policy, the people who decided, the models and the costs: think twice in a public repository.",
          }),
      })
      .strict()
      .optional()
      .meta({ description: "The record of how each change came to be, for audits." }),
    pullRequest: z
      .object({
        failedChecks: z
          .boolean()
          .optional()
          .meta({
            description:
              "While the pull request waits for a review or to be merged, failed checks on it send " +
              "the work back to the agent, with which checks failed. Default: `false`.",
          }),
        comments: z
          .boolean()
          .optional()
          .meta({
            description:
              "While the pull request waits, a comment that starts with `/nightmill` from someone " +
              "who may decide sends the work back to the agent, with what the comment says. " +
              "Default: `false`.",
          }),
      })
      .strict()
      .optional()
      .meta({ description: "What nightmill follows on its pull requests besides reviews." }),
    protected: z
      .array(PathPattern)
      .min(1)
      .optional()
      .meta({
        description:
          "Paths no agent may change, such as tests people wrote: a run that changes one is refused. " +
          "E.g. `tests/acceptance/**`.",
      }),
    skills: z
      .array(z.string().regex(/^org:\/\/[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "must be `org://<name>`"))
      .optional()
      .meta({
        description:
          "Skills of the organization's policies every agent may use, e.g. `org://release-notes`. " +
          "Skills in the repository's own `.claude/skills` need no entry.",
      }),
  })
  .strict()
  .superRefine((config, ctx) => {
    // A ticket gets its flow as it starts: only its labels are known then.
    for (const [index, rule] of (config.flows?.rules ?? []).entries()) {
      if (looksAtChange(rule.when)) {
        const message =
          "a flow is chosen as the ticket starts, by its labels: what it changes and its risk are not known then";
        ctx.addIssue({ code: "custom", path: ["flows", "rules", index, "when"], message });
      }
    }
    const stages = Object.entries(config.stages);
    if (stages.length === 0) {
      ctx.addIssue({ code: "custom", path: ["stages"], message: "needs at least one stage" });
    }
    const { assess } = config.risk ?? {};
    const rater = typeof assess === "object" ? assess.model : undefined;
    if (rater !== undefined && NAME_PATTERN.test(rater) && config.models?.[rater] === undefined) {
      const message = `model alias \`${rater}\` is not defined under \`models\``;
      ctx.addIssue({ code: "custom", path: ["risk", "assess", "model"], message });
    }
    for (const [name, stage] of stages) {
      checkStage(config, ["stages", name], stage, ctx);
    }
    // A stage sends failed work back to an agent stage before it that does the work.
    for (const [index, [name, stage]] of stages.entries()) {
      const back = stage.onFail?.sendBackTo;
      if (back === undefined) continue;
      const found = stages.slice(0, index).find(([other]) => other === back)?.[1];
      const writes =
        found !== undefined &&
        found.agent !== undefined &&
        found.kind === undefined &&
        !found.verifies &&
        found.uses === undefined;
      if (!writes) {
        const message = `\`${back}\` is no stage before this one in which an agent does the work`;
        ctx.addIssue({ code: "custom", path: ["stages", name, "onFail", "sendBackTo"], message });
      }
    }
    // A review looks at what an agent did before it, with that stage's settings.
    for (const [index, [name, stage]] of stages.entries()) {
      if (stage.kind !== "review") continue;
      const writes = ([, before]: (typeof stages)[number]) =>
        before.agent !== undefined &&
        before.kind === undefined &&
        !before.verifies &&
        before.uses === undefined;
      if (!stages.slice(0, index).some(writes)) {
        const message = "a `review` stage comes after a stage an agent works in";
        ctx.addIssue({ code: "custom", path: ["stages", name, "kind"], message });
      }
    }
    // The ends of each way are stages, or the flow's own; where work goes back, an agent works.
    const writes = (name: string) => {
      const stage = config.stages[name];
      return (
        stage !== undefined &&
        stage.agent !== undefined &&
        stage.kind === undefined &&
        !stage.verifies &&
        stage.uses === undefined
      );
    };
    for (const reserved of ["start", "end"]) {
      if (config.edges !== undefined && Object.hasOwn(config.stages, reserved)) {
        const message =
          "`start` and `end` are the ends of the flow in `edges`: name the stage otherwise";
        ctx.addIssue({ code: "custom", path: ["stages", reserved], message });
      }
    }
    const groups = new Map<string, { stages: string[]; join?: "all" | "any" }>();
    const alone = new Set<string>();
    for (const [index, edge] of (config.edges ?? []).entries()) {
      if (typeof edge === "string" && !EDGE_PATTERN.test(edge)) continue; // said already
      const { from, to, on, join } = edgeEnds(edge);
      const issue = (message: string) =>
        ctx.addIssue({ code: "custom", path: ["edges", index], message });
      const known = (name: string) => Object.hasOwn(config.stages, name);
      const [one, other] = [from[0] ?? "", to[0] ?? ""];
      if (from.length === 1) {
        if (one === "end") issue("nothing comes after `end`");
        else if (one !== "start" && !known(one)) issue(`\`${one}\` is no stage`);
        if (on === "passed") alone.add(one);
      }
      if (to.length === 1) {
        if (other === "start") issue("nothing leads back to `start`");
        else if (other !== "end" && !known(other)) issue(`\`${other}\` is no stage`);
        if (on === "passed") alone.add(other);
      }
      if (on === "failed") {
        if (from.length > 1 || to.length > 1) {
          issue("failed work goes back from one stage to one stage");
        } else if (one === "start") {
          issue("nothing fails at `start`");
        } else if (known(one) && (other === "end" || (known(other) && !writes(other)))) {
          issue(
            `failed work goes back to a stage in which an agent does the work; \`${other}\` is none`,
          );
        }
      }
      if (join !== undefined && from.length === 1) {
        issue("`join` is for an edge from stages side by side");
      }
      // Stages side by side: the same ones make one group, wherever they are named.
      for (const side of [from, to]) {
        if (side.length < 2) continue;
        const key = [...side].sort().join(",");
        const group = groups.get(key) ?? { stages: side };
        if (side === from && join !== undefined) {
          if (group.join !== undefined && group.join !== join) {
            issue(`\`[${side.join(", ")}]\` waits for all of them or for any one, not both`);
          }
          group.join = join;
        }
        groups.set(key, group);
      }
    }
    // A stage runs in one group at most, and only one that changes nothing and lets its work
    // pass by itself: two agents never push to the same branch at once.
    const seenIn = new Map<string, string>();
    for (const [key, { stages: members }] of groups) {
      for (const name of members) {
        const issue = (message: string) =>
          ctx.addIssue({ code: "custom", path: ["stages", name], message });
        const stage = config.stages[name];
        if (stage === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["edges"],
            message: `\`${name}\` is no stage`,
          });
          continue;
        }
        const other = seenIn.get(name);
        if (other !== undefined && other !== key) {
          issue("a stage runs side by side in one group of stages only");
        }
        seenIn.set(name, key);
        const checks =
          stage.suites !== undefined ||
          stage.kind === "check" ||
          stage.kind === "external" ||
          (stage.uses !== undefined && isBuiltinCheck(stage.uses)) ||
          (stage.agent !== undefined &&
            stage.kind === undefined &&
            (stage.verifies === true ||
              (stage.uses !== undefined && !stage.uses.startsWith("org://"))));
        if (!checks) {
          issue(
            "only tests, checks, external stages and stages that verify run side by side: they change nothing, so no two agents push to the branch at once",
          );
        }
        if (stage.gate !== undefined && stage.gate !== "auto") {
          issue("a stage that runs side by side has an `auto` gate: its group decides as one");
        }
        if (stage.when !== undefined) {
          issue(
            "a stage that runs side by side has no `when`: put the condition on the edge to its group",
          );
        }
        if (alone.has(name)) {
          issue(
            "it runs side by side with others: lead edges to and from the group of them, `[" +
              members.join(", ") +
              "]`",
          );
        }
      }
    }
    // What the ticket changes after the last merge would never be merged: after it come only
    // stages that change nothing, such as deployments from the default branch. With `edges`,
    // the graph says what comes after: see `flowChecks`.
    const last =
      config.edges === undefined ? stages.findLastIndex(([, stage]) => stage.kind === "merge") : -1;
    for (const [name, stage] of last === -1 ? [] : stages.slice(last + 1)) {
      const changesNothing =
        stage.kind === "notify" ||
        stage.gate === "manual" ||
        stage.suites !== undefined ||
        stage.environments !== undefined;
      if (!changesNothing) {
        const message =
          "after the last merge come only stages that change nothing: `notify`, tests, deployments and stages a person does; put a `merge` stage after this one";
        ctx.addIssue({ code: "custom", path: ["stages", name], message });
      }
    }
    for (const [name, task] of Object.entries(config.tasks ?? {})) {
      const { description: _, on, command: script, pipeline, learn, ...stage } = task;
      const issue = (path: string[], message: string) =>
        ctx.addIssue({ code: "custom", path: ["tasks", name, ...path], message });
      if (pipeline?.ref === "branch") {
        issue(["pipeline", "ref"], "a task has no branch of its own: use `default` or a name");
      }
      const command = script ?? pipeline;
      const ways = [script, pipeline, stage.agent].filter((way) => way !== undefined).length;
      if (ways !== 1) {
        issue([], "needs one of `agent`, `command` or `pipeline`");
      } else if (command !== undefined) {
        for (const field of [
          "model",
          "prompt",
          "agentReview",
          "gate",
          "autoApprove",
          "approvers",
        ] as const) {
          if (stage[field] !== undefined) issue([field], `\`${field}\` needs an \`agent\``);
        }
        if (learn) issue(["learn"], "`learn` needs an `agent`");
      } else {
        // A finding of the readiness check, or a follow-up, says what to do; the default prompt does the rest.
        if (
          stage.prompt === undefined &&
          !learn &&
          on.readiness === undefined &&
          on.followUps === undefined
        ) {
          issue([], "needs a `prompt` for its agent");
        }
        if (learn) {
          if (on.schedule === undefined) issue(["on"], "`learn` needs a `schedule`");
          if (stage.gate === "auto") {
            issue(["gate"], "a person has to review what agents are told; use `review`");
          }
          if (!config.principles?.some((principle) => principle.startsWith("repo://"))) {
            issue(["learn"], "needs `principles` in the repository to improve");
          }
        }
        if (on.alert !== undefined && stage.gate === "auto") {
          // Anyone who can make the software fail can write what an alert says.
          issue(["gate"], "a person has to review work on an alert; use `review`");
        }
        if (on.followUps !== undefined && stage.gate === "auto") {
          // An agent wrote the proposal, after reading what others wrote: tickets, code.
          issue(["gate"], "a person has to review work on a follow-up; use `review`");
        }
        checkStage(config, ["tasks", name], stage, ctx);
      }
      if (on.alert !== undefined && command !== undefined) {
        issue(["command"], "an alert needs an `agent` to work on it");
      }
      if (on.readiness !== undefined && command !== undefined) {
        issue(["command"], "the readiness check's findings need an `agent` to work on them");
      }
      if (on.followUps !== undefined && command !== undefined) {
        issue(["command"], "follow-ups need an `agent` to work on them");
      }
      checkTrigger(["tasks", name, "on"], on, ctx);
    }
  })
  .meta({ title: "nightmill factory.yaml" });

export type FactoryInput = z.input<typeof FactoryInput>;
export type StageInput = z.input<typeof StageInput>;

function checkTrigger(path: string[], on: z.output<typeof Trigger>, ctx: z.RefinementCtx): void {
  const issue = (field: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [...path, field], message });
  const kinds = (
    ["schedule", "push", "tag", "pullRequest", "alert", "readiness", "followUps"] as const
  ).filter((kind) => on[kind] !== undefined);
  if (kinds.length !== 1) {
    const message =
      "needs exactly one of `schedule`, `push`, `tag`, `pullRequest`, `alert`, `readiness` or `followUps`";
    ctx.addIssue({ code: "custom", path, message });
    return;
  }
  if (on.schedule === undefined && on.timeZone !== undefined) {
    issue("timeZone", "`timeZone` needs a `schedule`");
  }
  if (on.pullRequest === undefined) {
    for (const field of ["authors", "branches"] as const) {
      if (on[field] !== undefined) issue(field, `\`${field}\` needs \`pullRequest\``);
    }
  } else if (on.authors === undefined) {
    issue("pullRequest", "say whose pull requests count, in `authors`");
  }
  const { schedule, timeZone = "UTC" } = on;
  if (schedule === undefined) return;
  if (!isTimeZone(timeZone)) {
    issue(
      "timeZone",
      `there is no time zone \`${timeZone}\`; use a name such as \`Europe/Berlin\``,
    );
    return;
  }
  const problem = scheduleProblem({ schedule, timeZone });
  if (problem !== undefined) issue("schedule", problem);
}

function checkStage(
  config: z.output<typeof FactoryInput>,
  path: [section: "stages" | "tasks", name: string],
  written: z.output<typeof StageInput>,
  ctx: z.RefinementCtx,
): void {
  const issue = (field: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [...path, field], message });
  // nightmill's checks are `check` stages with nightmill's image.
  const builtin =
    written.uses !== undefined && isBuiltinCheck(written.uses) ? written.uses : undefined;
  if (builtin !== undefined) {
    for (const field of ["agent", "kind", "image", "command"] as const) {
      if (written[field] !== undefined) {
        issue(field, `\`${builtin}\` is nightmill's check, with its image: it has no \`${field}\``);
      }
    }
  }
  const stage: z.output<typeof StageInput> =
    builtin === undefined
      ? written
      : (({ uses: _, agent: __, command: ___, ...rest }) => ({
          ...rest,
          kind: "check" as const,
          image: builtinCheckImage(builtin),
        }))(written);

  // A `review` stage may name the agent that reviews.
  const review = stage.kind === "review";
  const kinds = (["agent", "suites", "environments", "kind"] as const).filter(
    (k) => stage[k] !== undefined && !(review && k === "agent"),
  );
  if (kinds.length > 1) {
    issue(
      kinds[1] ?? "agent",
      `a stage has only one of agent, suites, environments or kind, not ${kinds.join(" and ")}`,
    );
  }
  if (stage.kind !== undefined) {
    if (path[0] === "tasks") issue("kind", "only a stage of the pipeline has a `kind`");
    // What else a stage can say is about work, a gate or the network: these have none,
    // but who approves an `approval` stage, and what about.
    const who =
      stage.kind === "approval"
        ? ["approvers", "gateKind", "autoApprove"]
        : stage.kind === "review"
          ? ["network"]
          : stage.kind === "check"
            ? ["network", "with"]
            : stage.kind === "external"
              ? ["with"]
              : [];
    for (const field of ["gate", "approvers", "gateKind", "network", "with"] as const) {
      if (stage[field] !== undefined && !who.includes(field)) {
        const article = /^[aeiou]/.test(stage.kind) ? "an" : "a";
        issue(field, `${article} \`${stage.kind}\` stage has no \`${field}\``);
      }
    }
  }
  if (stage.rounds !== undefined && !review) issue("rounds", "only a `review` stage has `rounds`");
  if (stage.approvals !== undefined && stage.kind !== "approval") {
    issue("approvals", "only an `approval` stage has `approvals`");
  }
  const check = stage.kind === "check";
  if (check && stage.image === undefined) issue("image", "a `check` stage names its `image`");
  const external = stage.kind === "external";
  if (external) {
    const systems = (["url", "pipeline", "jira", "servicenow"] as const).filter(
      (field) => stage[field] !== undefined,
    );
    if (systems.length === 0) {
      issue(
        "url",
        "an `external` stage names the `url` it calls, or its `pipeline`, `jira` or `servicenow`",
      );
    } else if (systems.length > 1) {
      issue(
        systems[1] as string,
        `an \`external\` stage asks one system: \`${systems.join("` or `")}\``,
      );
    }
    const system = systems[0];
    if (system === "pipeline") {
      if (stage.secret !== undefined) {
        issue(
          "secret",
          "an `external` stage with a `pipeline` needs no `secret`: it runs in the repository's CI/CD",
        );
      }
      if (stage.pipeline?.timeout !== undefined) {
        issue(
          "pipeline",
          "an `external` stage waits `answerWithin` hours, not the pipeline's `timeout`",
        );
      }
    } else if (system !== undefined && stage.secret === undefined) {
      issue(
        "secret",
        system === "url"
          ? "an `external` stage names the `secret` that signs its calls and answers"
          : `an \`external\` stage names the \`secret\` it signs in to ${system === "jira" ? "Jira" : "ServiceNow"} with`,
      );
    }
    if (stage.with !== undefined && system !== "url") {
      issue(
        "with",
        "only an `external` stage with a `url` sends `with`; Jira and ServiceNow take `fields`",
      );
    }
  }
  for (const field of [
    "url",
    "secret",
    "answerWithin",
    "pipeline",
    "jira",
    "servicenow",
  ] as const) {
    if (stage[field] !== undefined && !external)
      issue(field, `only an \`external\` stage has \`${field}\``);
  }
  for (const field of ["image", "command", "failOn"] as const) {
    if (stage[field] !== undefined && !check)
      issue(field, `only a \`check\` stage has \`${field}\``);
  }
  // Resolved before validation where the organization's library is known: here it is not.
  if (stage.uses?.startsWith("org://")) {
    issue("uses", `your organization's library has no stage \`${stage.uses.slice(6)}\` here`);
  }
  const { onFail, limits } = stage;
  if (onFail !== undefined) {
    // Only what can fail and has work to send back: tests, checks, reviews, people's rejections.
    const fails =
      stage.suites !== undefined ||
      stage.verifies === true ||
      stage.uses !== undefined ||
      stage.kind === "review" ||
      stage.kind === "check" ||
      stage.kind === "external" ||
      stage.kind === "approval" ||
      stage.kind === "merge";
    if (!fails) {
      issue(
        "onFail",
        "only tests, checks, reviews, approvals, external stages and merges send work back",
      );
    }
    if (onFail.block && onFail.sendBackTo !== undefined) {
      issue("onFail", "either `sendBackTo` or `block`, not both");
    }
    if (review && onFail.rounds !== undefined) {
      issue("onFail", "a `review` stage says how often in its own `rounds`");
    }
  }
  if (limits !== undefined) {
    const runs =
      (stage.agent !== undefined && stage.kind === undefined) ||
      stage.suites !== undefined ||
      review ||
      check;
    if (!runs)
      issue(
        "limits",
        "only stages with runs of their own have `limits`: agents, tests, reviews, checks",
      );
  }
  if (review) {
    // It looks and changes nothing: what it is told, and by which agent and model, is all.
    for (const field of [
      "agentReview",
      "autoApprove",
      "delivers",
      "questions",
      "verifies",
      "uses",
      "mcp",
    ] as const) {
      if (stage[field] !== undefined) issue(field, `a \`review\` stage has no \`${field}\``);
    }
    if (stage.model !== undefined && NAME_PATTERN.test(stage.model)) {
      if (config.models?.[stage.model] === undefined) {
        issue("model", `model alias \`${stage.model}\` is not defined under \`models\``);
      }
    }
  }
  if (stage.kind === "notify" && stage.to === undefined) {
    issue("to", "a `notify` stage names the channels to tell");
  }
  for (const field of ["to", "message"] as const) {
    if (stage[field] !== undefined && stage.kind !== "notify") {
      issue(field, `only a \`notify\` stage has \`${field}\``);
    }
  }
  const hidden = (stage.suites ?? []).filter((suite) => config.suites?.[suite]?.hidden === true);
  if (hidden.length > 0 && hidden.length < (stage.suites ?? []).length) {
    issue(
      "suites",
      `runs hidden suites (${hidden.join(", ")}) and others: put the hidden ones into a stage of their own, so that no agent sees their output`,
    );
  }
  const isManual = stage.gate === "manual";
  if (kinds.length === 0 && !isManual) {
    ctx.addIssue({
      code: "custom",
      path: [...path],
      message:
        "needs `agent`, `suites`, `environments` or `kind`, or `gate: manual` if a human does it",
    });
  }
  if (isManual && stage.agent !== undefined) {
    issue("agent", "a `manual` stage is done by a human, so it has no agent");
  }

  if (review) {
    // Checked above.
  } else if (stage.agent === undefined) {
    for (const field of [
      "model",
      "prompt",
      "agentReview",
      ...(stage.kind === "approval" ? [] : (["autoApprove"] as const)),
      "delivers",
      "questions",
      "verifies",
      "uses",
      "mcp",
    ] as const) {
      if (stage[field] !== undefined) issue(field, `\`${field}\` needs an \`agent\``);
    }
  } else if (stage.model === undefined) {
    if (config.models?.default === undefined) {
      issue("agent", "has no `model` and there is no `models.default`");
    }
  } else if (NAME_PATTERN.test(stage.model) && config.models?.[stage.model] === undefined) {
    issue("model", `model alias \`${stage.model}\` is not defined under \`models\``);
  }
  if (stage.uses !== undefined) {
    // nightmill's instructions are what it checks.
    for (const field of ["prompt", "verifies"] as const) {
      if (stage[field] !== undefined)
        issue(field, `a stage that \`uses\` a built-in stage has no \`${field}\``);
    }
  }
  if (stage.verifies || stage.uses !== undefined) {
    // It changes nothing and looks at what others did, so these do not apply.
    for (const field of ["delivers", "questions", "agentReview"] as const) {
      if (stage[field] !== undefined) {
        issue(field, `a stage that \`${stage.uses ? "uses" : "verifies"}\` has no \`${field}\``);
      }
    }
    if (path[0] === "tasks") {
      if (stage.uses) issue("uses", "only a stage of the pipeline uses a built-in stage");
      else issue("verifies", "only a stage of the pipeline verifies");
    }
  }
  const reviewModel = typeof stage.agentReview === "object" ? stage.agentReview.model : undefined;
  if (
    reviewModel !== undefined &&
    NAME_PATTERN.test(reviewModel) &&
    config.models?.[reviewModel] === undefined
  ) {
    issue("agentReview", `model alias \`${reviewModel}\` is not defined under \`models\``);
  }

  if (stage.environments !== undefined) {
    if (stage.gate !== undefined) {
      issue("gate", "a deploy stage has one gate per environment, set it there");
    }
    if (stage.approvers !== undefined) {
      issue("approvers", "a deploy stage has approvers per environment, set them there");
    }
    if (Object.keys(stage.environments).length === 0) {
      issue("environments", "needs at least one environment");
    }
    for (const [env, settings] of Object.entries(stage.environments)) {
      if (settings.pipeline !== undefined) {
        for (const field of [
          "command",
          "check",
          "canary",
          "after",
          "rollback",
          "network",
        ] as const) {
          if (settings[field] !== undefined) {
            ctx.addIssue({
              code: "custom",
              path: [...path, "environments", env, field],
              message: `\`${field}\` runs in nightmill's sandbox; with \`pipeline\`, the CI does it`,
            });
          }
        }
      }
      for (const field of ["canary", "rollback"] as const) {
        if (settings[field] !== undefined && settings.command === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [...path, "environments", env, field],
            message: `\`${field}\` needs a \`command\` that deploys`,
          });
        }
      }
      if (
        settings.after !== undefined &&
        settings.command === undefined &&
        settings.check === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: [...path, "environments", env, "after"],
          message: "`after` follows a `command` or `check`",
        });
      }
      if (settings.approvers !== undefined && (settings.gate ?? "review") === "auto") {
        ctx.addIssue({
          code: "custom",
          path: [...path, "environments", env, "approvers"],
          message: "an `auto` gate has no approvers",
        });
      }
    }
  } else if (stage.approvers !== undefined && (stage.gate ?? "review") === "auto") {
    issue("approvers", "an `auto` gate has no approvers");
  }
  if (stage.gateKind !== undefined) {
    // Who may decide follows from it: a stage that may change code stays `code`.
    const delivered = stage.delivers === undefined ? undefined : [stage.delivers].flat();
    const documents = deliversDocuments(delivered) && !stage.verifies;
    const allowed = documents
      ? ["requirements", "architecture"]
      : isManual && stage.agent === undefined
        ? ["requirements", "architecture", "code", "verification"]
        : stage.kind === "approval"
          ? ["requirements", "architecture", "code"]
          : [];
    if (!allowed.includes(stage.gateKind)) {
      issue(
        "gateKind",
        allowed.length === 0
          ? "only a stage that `delivers` only documents (under `docs/` or `architecture/`, or text files), a `manual` stage or an `approval` stage names its `gateKind`"
          : `here it is one of ${allowed.map((kind) => `\`${kind}\``).join(", ")}`,
      );
    }
  }
  if (stage.autoApprove === false && stage.gate === "auto") {
    issue("autoApprove", "an `auto` gate has no human to approve; use `gate: review`");
  }
}
