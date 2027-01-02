import { readFile } from "node:fs/promises";
import {
  checkLibraryFlow,
  checkLibraryStage,
  DEFAULT_OPTIONS,
  FLOW_REF,
  GATE_KINDS,
  REQUIRABLE_STAGE_NAMES,
  type RequiredStage,
  RiskInput,
} from "@nightmill/core";
import { ISOLATIONS, isEgressHost } from "@nightmill/sdk";
import { parse } from "yaml";
import { z } from "zod";
import { BUILT_IN_ROLES, DEFAULT_ROLES, ROLE_NAME, ROLES } from "../api/roles.js";
import type { SharedBudget } from "../factory/budget.js";

export const BuiltinStages = z
  .array(z.enum(REQUIRABLE_STAGE_NAMES as [RequiredStage, ...RequiredStage[]]))
  .max(REQUIRABLE_STAGE_NAMES.length)
  .refine((names) => new Set(names).size === names.length, "names one twice");

const Name = z
  .string()
  .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes");
const PluginSettings = z.record(z.string(), z.unknown());
/** Who maintains a project group: `user:<e-mail address>` or `group:<provider group>`. */
export const Maintainer = z
  .string()
  .trim()
  .max(300)
  .regex(/^(user:[^\s@]+@[^\s@]+|group:\S+)$/, "use user:<e-mail address> or group:<group>");

/** Whether an account maintains a project group, by its maintainers. */
export function maintains(
  maintainers: readonly string[],
  account: { email: string; groups?: readonly string[] | undefined },
): boolean {
  return maintainers.some(
    (rule) =>
      rule.toLowerCase() === `user:${account.email.toLowerCase()}` ||
      (rule.startsWith("group:") && (account.groups ?? []).includes(rule.slice("group:".length))),
  );
}

/**
 * Why a maintainer's flow policy for a group would be looser than the
 * company's; undefined if it is as strict or stricter.
 */
export function looserFlowPolicy(
  company: PoliciesContent["flowPolicy"],
  policy: {
    mode: "open" | "choose" | "enforced";
    offer: string[];
    flow?: string | undefined;
    rules: { flow: string }[];
  },
): string | undefined {
  if (company === undefined || company.mode === "open") return undefined;
  if (company.mode === "enforced") {
    return "the organization enforces the flow of all projects: only an administrator changes it";
  }
  const offered = (ref: string) =>
    company.offer.some(
      (offer) => offer === ref || (!offer.includes("@") && ref.replace(/@\d+$/, "") === offer),
    );
  const named =
    policy.mode === "choose"
      ? policy.offer
      : policy.mode === "enforced"
        ? [
            ...(policy.flow === undefined ? [] : [policy.flow]),
            ...policy.rules.map(({ flow }) => flow),
          ]
        : undefined;
  if (named === undefined) {
    return "the organization lets projects choose only among the flows it offers: a group cannot open that";
  }
  const others = named.filter((ref) => !offered(ref));
  return others.length === 0
    ? undefined
    : `the organization does not offer ${others.join(", ")}: choose among ${company.offer.join(", ")}`;
}

/** A flow of the organization's or of nightmill's, as projects name it; not their own stages. */
const PolicyFlowRef = z
  .string()
  .regex(FLOW_REF, "`org://<name>` or `nightmill://<name>`, with `@<version>` to pin one")
  .refine((ref) => ref !== "own", "name a flow of the organization's or of nightmill's");
const FlowPolicySchema = z
  .strictObject({
    mode: z.enum(["open", "choose", "enforced"]).default("open"),
    /** `choose`: the flows projects choose among. */
    offer: z.array(PolicyFlowRef).max(50).default([]),
    /** `enforced`: the flow of every ticket, unless a rule gives it another. */
    flow: PolicyFlowRef.optional(),
    /** `enforced`: by their labels, the first that matches. */
    rules: z
      .array(
        z.strictObject({
          labels: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
          flow: PolicyFlowRef,
        }),
      )
      .max(50)
      .default([]),
  })
  .superRefine((policy, ctx) => {
    if (policy.mode === "choose" && policy.offer.length === 0) {
      ctx.addIssue({ code: "custom", path: ["offer"], message: "offer at least one flow" });
    }
    if (policy.mode === "enforced" && policy.flow === undefined) {
      ctx.addIssue({ code: "custom", path: ["flow"], message: "name the flow it enforces" });
    }
  });

/** Where images of checks may come from, such as `ghcr.io/acme/`: a registry, or a path in one. */
export const CheckRegistry = z
  .string()
  .trim()
  .max(200)
  .regex(
    /^[a-z0-9.-]+\.[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)*\/?$/,
    "a registry or a path in one, such as `ghcr.io/acme/`",
  );

/** Whether an image, such as `ghcr.io/acme/scan@sha256:…`, comes from one of the registries. */
export function fromCheckRegistry(image: string, registries: readonly string[]): boolean {
  return registries.some((registry) =>
    image.startsWith(registry.endsWith("/") ? registry : `${registry}/`),
  );
}

/** A git repository of stages and flows, pinned: a tag, or a commit. */
export const StagePack = z.strictObject({
  /** Such as `github.com/acme/nightmill-stages`, on a host nightmill has under `scm`. */
  repository: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._-]+){2,}$/,
      "a repository such as `github.com/acme/stages`",
    ),
  /** A tag, such as `v1.2.0`, or a commit: read once, so it should not move. */
  ref: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "a tag such as `v1.2.0`, or a commit"),
  /** The SCM host of `scm` it is read with; default: that of the projects on its host. */
  scm: Name.optional(),
});

/** A flow's stages and edges, as `factory.yaml` writes them; checked on their own here. */
const FlowContent = z
  .object({ stages: z.record(z.string(), z.unknown()), edges: z.array(z.unknown()).optional() })
  .passthrough()
  .superRefine((flow, ctx) => {
    const { stages, edges } = flow;
    for (const { path, message } of checkLibraryFlow({ stages, ...(edges && { edges }) })) {
      ctx.addIssue({ code: "custom", path: path === "" ? [] : path.split("."), message });
    }
  });
const FlowVersion = z.strictObject({
  version: z.int().min(1),
  stages: z.record(z.string(), z.unknown()),
  edges: z.array(z.unknown()).optional(),
  /** Who published it, and when. */
  author: z.string().max(200).optional(),
  at: z.string().max(40).optional(),
});
const LibraryFlowSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).optional(),
    versions: z.array(FlowVersion.and(FlowContent)).max(500).default([]),
    draft: z
      .strictObject({
        stages: z.record(z.string(), z.unknown()),
        edges: z.array(z.unknown()).optional(),
        author: z.string().max(200).optional(),
        at: z.string().max(40).optional(),
      })
      .and(FlowContent)
      .optional(),
  })
  .superRefine((flow, ctx) => {
    const numbers = flow.versions.map(({ version }) => version);
    if (new Set(numbers).size !== numbers.length) {
      ctx.addIssue({
        code: "custom",
        path: ["versions"],
        message: "each version has its own number",
      });
    }
  });

/** A stage of the library, as `factory.yaml` writes one; checked on its own here. */
const LibraryStage = z.record(z.string(), z.unknown()).superRefine((stage, ctx) => {
  for (const { path, message } of checkLibraryStage(stage)) {
    ctx.addIssue({ code: "custom", path: path === "" ? [] : path.split("."), message });
  }
});

const RoleRule = z
  .string()
  .regex(/^(group:.+|user:[^\s@]+@[^\s@]+|everyone)$/, "use `group:`, `user:` or `everyone`");

const RoleName = z.string().regex(ROLE_NAME, "use lowercase letters, digits and dashes");

/** Who gets which role, by its name: a built-in one or one under `roles`. */
export const RoleRules = z.record(RoleName, z.array(RoleRule));

/** A company role: what it is called, what it may reach, and which gates it decides. */
export const RoleDefinitionInput = z.strictObject({
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional(),
  access: z.enum(ROLES),
  gates: z.array(z.enum(GATE_KINDS)).default([]),
  answers: z.boolean().default(false),
});

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const OidcConfig = z.strictObject({
  /** What the button on the login page says. */
  name: z.string().min(1).max(50).default("single sign-on"),
  issuer: z.url({ protocol: /^https?$/ }).refine((text) => {
    const { protocol, hostname } = new URL(text);
    return protocol === "https:" || LOCAL.has(hostname);
  }, "must be an https address"),
  clientId: z.string().min(1),
  /** A client without a secret; otherwise it is in the secret file `oidc_client_secret`. */
  publicClient: z.boolean().default(false),
  scopes: z.array(z.string().min(1)).default(["openid", "email", "profile"]),
  groupsClaim: z.string().min(1).default("groups"),
  /** Takes the e-mail address as it comes, for providers that do not say whether they checked it. */
  trustEmail: z.boolean().default(false),
  roles: RoleRules.refine(
    (roles) => Object.values(roles).some((rules) => rules?.length),
    "give someone a role",
  ),
});

/** S3-compatible storage for copies of the backups; the key is in the secrets `s3_access_key_id` and `s3_secret_access_key`. */
export const S3Copies = z.strictObject({
  /** Such as `https://s3.eu-central-1.amazonaws.com`; plain http only on this host. */
  endpoint: z
    .url({ protocol: /^https?$/ })
    .refine((text) => {
      const { protocol, hostname } = new URL(text);
      return protocol === "https:" || LOCAL.has(hostname);
    }, "must be an https address")
    .refine((text) => {
      const { pathname, search, username } = new URL(text);
      return pathname === "/" && search === "" && username === "";
    }, "only the address of the storage, without a path"),
  region: z
    .string()
    .regex(/^[a-z0-9-]+$/, "such as `eu-central-1`")
    .default("us-east-1"),
  bucket: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
      "a bucket name: lowercase letters, digits, `.` and `-`",
    ),
  /** Where in the bucket, such as `nightmill/`; empty for the bucket's top. */
  prefix: z
    .string()
    .max(200)
    .regex(/^([A-Za-z0-9._-]+\/)*$/, "folders ending in `/`, such as `nightmill/`")
    .default("nightmill/"),
  /** The bucket in the path, as MinIO and some others want it. */
  pathStyle: z.boolean().default(false),
});

const Folder = z
  .string()
  .max(200)
  .regex(/^([A-Za-z0-9._-]+\/)*$/, "folders ending in `/`, such as `nightmill/`")
  .default("nightmill/");

/** An https address, or http on this host. */
const SafeUrl = z
  .url({ protocol: /^https?$/ })
  .refine((text) => {
    const { protocol, hostname } = new URL(text);
    return protocol === "https:" || LOCAL.has(hostname);
  }, "must be an https address")
  .refine((text) => {
    const { search, hash, username, password } = new URL(text);
    return search === "" && hash === "" && username === "" && password === "";
  }, "without a query, a fragment or a user");

/** Azure Blob Storage for copies of the backups; the SAS token is in the secret `azure_sas_token`. */
export const AzureCopies = z
  .strictObject({
    /** The storage account, such as `acme`: its address is `https://acme.blob.core.windows.net`. */
    account: z
      .string()
      .regex(/^[a-z0-9]{3,24}$/, "a storage account name: 3 to 24 lowercase letters and digits")
      .optional(),
    /** Instead of `account`: the address of the blob service, such as for another cloud or Azurite. */
    endpoint: SafeUrl.optional(),
    container: z
      .string()
      .regex(
        /^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/,
        "a container name: lowercase letters, digits and single dashes",
      ),
    prefix: Folder,
  })
  .refine(({ account, endpoint }) => (account === undefined) !== (endpoint === undefined), {
    message: "set `account` or `endpoint`",
  });

/** A folder on a WebDAV server for copies of the backups; the password is in the secret `webdav_password`. */
export const WebDavCopies = z.strictObject({
  /** The folder, such as `https://cloud.example.com/remote.php/dav/files/nightmill/backups/`. */
  url: SafeUrl,
  user: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^:]+$/, "a user name without `:`"),
});

/** Where copies of the backups go: one of them. */
export const COPY_KINDS = ["s3", "azure", "webdav"] as const;
export type CopyKind = (typeof COPY_KINDS)[number];

/** Copies of the backups elsewhere, in case the disk is lost. */
export const InstanceCopies = z
  .strictObject({
    s3: S3Copies.optional(),
    azure: AzureCopies.optional(),
    webdav: WebDavCopies.optional(),
    /** The latest so many are kept there. */
    keep: z.int().positive().max(1000).default(30),
  })
  .refine((copies) => COPY_KINDS.filter((kind) => copies[kind] !== undefined).length === 1, {
    message: "set one of `s3`, `azure` or `webdav`",
  });

/**
 * What test suites recorded, such as videos of the ticket's screens: how long
 * they stay once the ticket is over, and where, if not in the git copies on
 * this server. The secrets are `recordings_<kind>_<name>`, such as
 * `recordings_s3_access_key_id`.
 */
export const InstanceRecordings = z
  .strictObject({
    /** Days after the ticket is done or cancelled; 0 lets go of them at once. */
    keepDays: z.int().min(0).max(3650).default(7),
    s3: S3Copies.optional(),
    azure: AzureCopies.optional(),
    webdav: WebDavCopies.optional(),
  })
  .refine((recordings) => COPY_KINDS.filter((kind) => recordings[kind] !== undefined).length <= 1, {
    message: "set at most one of `s3`, `azure` or `webdav`",
  });

/**
 * Object storage that servers share instead of a shared directory: run
 * results until they are pushed, the output of runs, and recordings that have
 * no storage of their own. Each server then keeps git copies of its own. The
 * secrets are `shared_<kind>_<name>`, such as `shared_s3_access_key_id`.
 */
export const InstanceSharedStorage = z
  .strictObject({
    s3: S3Copies.optional(),
    azure: AzureCopies.optional(),
    webdav: WebDavCopies.optional(),
  })
  .refine((shared) => COPY_KINDS.filter((kind) => shared[kind] !== undefined).length === 1, {
    message: "set one of `s3`, `azure` or `webdav`",
  });

/** Whether the recordings go to storage elsewhere. */
export const hasRecordingStorage = (recordings: z.infer<typeof InstanceRecordings>) =>
  COPY_KINDS.some((kind) => recordings[kind] !== undefined);

const Price = z.number().nonnegative();

const ModelId = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*\/\S+$/, "use `<provider>/<model>`, such as `openai/gpt-x`");

/**
 * The models projects use: aliases such as `default`, which a `factory.yaml`
 * can set differently, and which models it may use at all.
 */
export const ModelRules = z.strictObject({
  /** Such as `default: anthropic/claude-opus-5-5`; a project's own alias of the name wins. */
  aliases: z.record(Name, ModelId).default({}),
  /**
   * `<provider>/<model>`, or ending in `*` for all that begin so, such as
   * `openai/*`. Empty: any model the egress proxy offers.
   */
  allowed: z
    .array(
      z
        .string()
        .max(200)
        .regex(
          /^[a-z0-9][a-z0-9-]*\/(?:[^\s*]+\*?|\*)$/,
          "use `<provider>/<model>`, or `<provider>/*`; `*` only at the end",
        ),
    )
    .default([]),
  /**
   * Models to go on with when a model's provider fails or turns a run away
   * (rate limits, overload): `anthropic/claude-opus-5-5: [bedrock/…]`, tried
   * in order on the stage's next try. Only those the project may use count.
   */
  fallbacks: z.record(ModelId, z.array(ModelId).min(1).max(5)).default({}),
});
export type ModelRules = z.infer<typeof ModelRules>;

/**
 * What may be spent on models, in US dollars per calendar day and month in
 * UTC: no new run starts once one is used up. The channels for `budget`
 * hear when the spending reaches each of the `alerts`, in percent.
 */
export const BudgetRules = z
  .strictObject({
    dayUsd: z.number().positive().optional(),
    monthUsd: z.number().positive().optional(),
    alerts: z.array(z.int().min(1).max(100)).max(5).default([80, 100]),
  })
  .refine(({ dayUsd, monthUsd }) => dayUsd !== undefined || monthUsd !== undefined, {
    message: "set `dayUsd`, `monthUsd` or both",
  });
export type BudgetRules = z.infer<typeof BudgetRules>;

export const RUN_PRIORITIES = ["high", "normal", "low"] as const;
export type RunPriority = (typeof RUN_PRIORITIES)[number];

/** How many runs at once, and whose runs go first when they wait for a runner. */
export const RunRules = z.strictObject({
  /**
   * Runs at the same time, at most: in the policies, each project's; in a
   * project group, those of all its projects together; in a project, its own.
   */
  max: z.int().positive().max(1000).optional(),
  /** Whose runs a free runner takes first. */
  priority: z.enum(RUN_PRIORITIES).optional(),
});
export type RunRules = z.infer<typeof RunRules>;

/**
 * Guards against runaway tickets. Left out: as the level above (a project's
 * groups, then the policies); `null`: none at this level.
 */
export const CostRules = z.strictObject({
  /**
   * In US dollars: what a ticket may cost before a person has to let it go
   * on, counted since a person last stepped in (decided, answered, retried).
   */
  ticketUsd: z.number().positive().max(100_000).nullable().optional(),
  /**
   * A ticket, or a project's day, that costs this many times its usual tells
   * the notification channels for `budget`.
   */
  unusual: z.number().min(1.5).max(100).nullable().optional(),
});
export type CostRules = z.infer<typeof CostRules>;

/** Without any setting: a person looks at a ticket after $50, and at 3 times the usual. */
export const DEFAULT_COSTS = { ticketUsd: 50, unusual: 3 } as const;

/**
 * When nightmill tightens a project's autonomy by itself: of its last
 * `window` merged tickets, more than `failureRate` failed after the merge, or
 * more than `reworkRate` were sent back at a gate. `null` turns that one off.
 */
export const AutonomyRules = z.strictObject({
  failureRate: z.number().gt(0).max(1).nullable().optional(),
  reworkRate: z.number().gt(0).max(1).nullable().optional(),
  window: z.number().int().min(4).max(200).optional(),
});
export type AutonomyRules = z.infer<typeof AutonomyRules>;

/** Without any setting: over the last 20 merged tickets, 20% failed or half came back. */
export const DEFAULT_AUTONOMY = { failureRate: 0.2, reworkRate: 0.5, window: 20 } as const;

/** `<host>/<path>`, such as `github.com/acme/shop`. */
export const RepositoryPath = z
  .string()
  .regex(/^[a-z0-9.-]+(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){2,}$/, "use `<host>/<owner>/<name>`")
  .refine((value) => !value.endsWith(".git"), "leave out `.git`");

/** The project's other repositories, by a short name. */
export const OtherRepositories = z
  .record(
    Name,
    z.strictObject({
      repository: RepositoryPath,
      /** Name under `scm`. Default: the project's. */
      scm: z.string().optional(),
      /**
       * Its agents may change it, too: a pull request there for each ticket,
       * merged together with the project's.
       */
      write: z.boolean().optional(),
      /**
       * No agent ever gets it: only test suites and deploy steps, such as
       * protected acceptance tests.
       */
      hidden: z.boolean().optional(),
    }),
  )
  .refine((entries) => Object.keys(entries).length <= 10, "at most 10")
  .refine(
    (entries) => Object.values(entries).every((entry) => !(entry.hidden && entry.write)),
    "a repository hidden from agents cannot be one they change (`hidden` and `write`)",
  );

const ProjectConfig = z.strictObject({
  slug: Name,
  name: z.string().min(1).optional(),
  repository: RepositoryPath,
  /** Name under `scm`. May be left out if there is only one. */
  scm: z.string().optional(),
  /**
   * The project's other repositories, by a short name: its agents read them
   * at the head of their default branch, and change only `repository`.
   */
  repositories: OtherRepositories.default({}),
  tracker: z
    .strictObject({ plugin: z.string(), with: PluginSettings.default({}) })
    .default({ plugin: "git", with: {} }),
  /** Path of the pipeline definition in the repository. */
  factory: z.string().min(1).default("factory.yaml"),
  /** MCP servers its `factory.yaml` may name. How to reach them is in `egress.json`. */
  mcp: z.array(Name).default([]),
  /**
   * Private package registries its runs may read, besides those of its groups
   * and the policies. Where they are and their credentials: Agents → Registries, or `egress.json`.
   */
  registries: z.array(Name).default([]),
  /**
   * Roles in this project only, on top of the one each account has: they
   * give more, never less.
   */
  roles: RoleRules.optional(),
  /**
   * Models for this project only: its aliases come before those of the
   * policies, and its `allowed`, if it has one, replaces theirs.
   */
  models: ModelRules.optional(),
  /** Its own limit of runs at once, and priority: before those of its groups and the policies. */
  runs: RunRules.optional(),
  /** In US dollars, per calendar day and month in UTC. No new run starts once one is used up. */
  budget: BudgetRules.optional(),
  /** Its own cost limit per ticket and alert for unusual costs: before its groups' and the policies'. */
  costs: CostRules.optional(),
  /** When nightmill tightens its autonomy: before its groups' and the policies'. */
  autonomy: AutonomyRules.optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/** What the policies give projects: all of them, or those of one project group. */
const POLICIES = {
  /** The models its projects use and may use. */
  models: ModelRules.prefault({}),
  /** How many runs at once, and their priority. */
  runs: RunRules.prefault({}),
  /** The cost limit per ticket and the alert for unusual costs. */
  costs: CostRules.prefault({}),
  /** When nightmill tightens a project's autonomy by itself. */
  autonomy: AutonomyRules.prefault({}),
  /**
   * Guidelines for the agents. A required one goes to every project it is for;
   * the others to those whose `factory.yaml` names `org://<name>` in
   * `principles`, or has `extends: org://defaults`.
   */
  principles: z
    .record(
      Name,
      z.strictObject({
        text: z.string().trim().min(1).max(100_000),
        required: z.boolean().default(false),
      }),
    )
    .default({}),
  /** Skills the agents may use, as Claude Code skills, offered like principles. */
  skills: z
    .record(
      Name.max(64),
      z.strictObject({
        /** When the agent should use it: the agent decides by this. */
        description: z.string().trim().min(1).max(1024),
        text: z.string().trim().min(1).max(100_000),
        required: z.boolean().default(false),
      }),
    )
    .default({}),
  /**
   * MCP servers its projects may name in their `factory.yaml`, besides those
   * under their own `mcp`. How to reach them is in `egress.json`.
   */
  mcp: z.array(Name).default([]),
  /** Private package registries its projects' runs may read; set up under Agents → Registries or in `egress.json`. */
  registries: z.array(Name).default([]),
  /**
   * The library of stages: a stage of a project's `factory.yaml` that
   * `uses: org://<name>` is the one here, with all its settings, as
   * `factory.yaml` writes a stage.
   */
  stages: z.record(Name.max(63), LibraryStage).default({}),
  /**
   * Earlier versions of the library's stages, by name: projects pin one with
   * `uses: org://<name>@<version>`. The stage under `stages` is the next
   * version after the last one here. The web interface keeps them by itself.
   */
  stageVersions: z
    .record(
      Name.max(63),
      z
        .array(
          z.strictObject({
            version: z.int().min(1),
            stage: LibraryStage,
            /** Who put the next version in its place, and when. */
            replacedBy: z.string().max(200).optional(),
            replacedAt: z.string().max(40).optional(),
          }),
        )
        .max(500)
        .superRefine((versions, ctx) => {
          const numbers = versions.map(({ version }) => version);
          if (numbers.some((number, index) => index > 0 && number <= (numbers[index - 1] ?? 0))) {
            ctx.addIssue({
              code: "custom",
              message: "versions count up, each with its own number",
            });
          }
        }),
    )
    .default({}),
  /**
   * Flows projects take with `flows: { default: org://<name> }`: published
   * versions they follow or pin, and a draft that is not yet one.
   */
  flows: z.record(Name.max(63), LibraryFlowSchema).default({}),
  /**
   * Which flows its projects' tickets may take: `open`, any, their own stages
   * too; `choose`, only those it offers; `enforced`, the one it sets. A
   * group's replaces the company's for its projects.
   */
  flowPolicy: FlowPolicySchema.optional(),
  /**
   * What none of its projects' `factory.yaml` can go below. The defaults allow
   * everything; each setting only ever makes pipelines stricter.
   */
  minimum: z
    .strictObject({
      /** `review`: `auto` gates wait for a human, as `review` gates do. */
      gate: z.enum(["auto", "review"]).default("auto"),
      /** The most risk a project may approve by itself. */
      autoApprove: z.enum(["none", "low", "medium"]).default("medium"),
      /** `false`: no project merges by itself. */
      autoMerge: z.boolean().default(true),
      /**
       * nightmill's built-in stages each pipeline has: added after the last
       * stage that changes code, where the pipeline does not use them yet.
       */
      stages: BuiltinStages.default([]),
      /**
       * Stages of the library each pipeline has, by name: added after the last
       * stage that changes code, where the pipeline does not use them yet.
       */
      library: z
        .array(
          z
            .string()
            .max(104)
            .regex(
              /^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?$/,
              "a stage of the library, or `<pack>/<stage>` of a stage pack",
            ),
        )
        .max(20)
        .default([]),
      /**
       * Checks every pipeline runs and no project can drop, such as secret
       * scanning or licence checks: a shell command each, run in the project's
       * sandbox right after the last stage that changes code.
       */
      suites: z
        .record(
          Name,
          z.strictObject({
            description: z.string().trim().min(1).max(500).optional(),
            command: z.string().trim().min(1).max(10_000),
            /** Network profiles it may reach, such as for its tool's database. */
            network: z.array(Name).default([]),
          }),
        )
        .default({}),
      /** The only network profiles projects may use; left out: any. */
      networks: z.array(Name).optional(),
      /**
       * `true`: a stage chooses only its agent. The agent's model counts, not
       * a `model` of the stage's own, so the company decides which model each
       * agent runs. A project can still add MCP servers and skills it may use.
       */
      fixedAgents: z.boolean().default(false),
    })
    .prefault({}),
};

/**
 * What a project may leave out of the policies' rules: `principle:<name>`,
 * `skill:<name>` (required ones), `stage:<built-in stage>`, `check:<name>`
 * (required checks), `network:<profile>`, the minimum's `gate`,
 * `autoApprove` and `autoMerge`, or `flow`, the flow policy.
 */
export const EXCEPTION_RULE =
  /^(?:(?:principle|skill|stage|check|network):[a-z][a-z0-9]*(?:-[a-z0-9]+)*|gate|autoApprove|autoMerge|flow)$/;
const PolicyException = z.strictObject({
  project: Name,
  rule: z
    .string()
    .regex(
      EXCEPTION_RULE,
      "use principle:<name>, skill:<name>, stage:<name>, check:<name>, network:<profile>, gate, autoApprove, autoMerge or flow",
    ),
  reason: z.string().trim().min(1).max(500),
  /** Who answers for it: an e-mail address or a name. */
  owner: z.string().trim().min(1).max(200),
  /** Its last day, `YYYY-MM-DD`. */
  expires: z.iso.date(),
});

const HttpsUrl = z.url({ protocol: /^https$/ }).refine((url) => {
  const parsed = new URL(url);
  return (
    parsed.username === "" && parsed.password === "" && parsed.search === "" && parsed.hash === ""
  );
}, "an https address without login, query or fragment");

/**
 * HashiCorp Vault (or OpenBao), for secrets and as a key service. Its own
 * credential is a file in the secrets directory, or the pod's identity.
 */
export const InstanceVault = z.strictObject({
  address: HttpsUrl,
  /** Vault Enterprise namespace. */
  namespace: z.string().min(1).optional(),
  /** A CA certificate file for Vault's TLS, if it is not publicly trusted. */
  caFile: z.string().min(1).optional(),
  auth: z
    .discriminatedUnion("method", [
      /** The token in the file `vault_token`. */
      z.strictObject({ method: z.literal("token") }),
      /** The pod's service account token, for a Vault role. */
      z.strictObject({
        method: z.literal("kubernetes"),
        role: z.string().min(1),
        mount: z
          .string()
          .regex(/^[a-z0-9_/-]+$/)
          .default("kubernetes"),
        tokenFile: z.string().min(1).default("/var/run/secrets/kubernetes.io/serviceaccount/token"),
      }),
      /** The role id in `vault_role_id`, the secret id in `vault_secret_id`. */
      z.strictObject({
        method: z.literal("approle"),
        mount: z
          .string()
          .regex(/^[a-z0-9_/-]+$/)
          .default("approle"),
      }),
    ])
    .prefault({ method: "token" }),
  /**
   * Plugin secrets from a KV version 2 engine: `<plugin>_<name>` is the key
   * `value` of the secret `<path>/<plugin>_<name>`, after files, before stored ones.
   */
  secrets: z
    .strictObject({
      mount: z
        .string()
        .regex(/^[a-z0-9_/-]+$/)
        .default("secret"),
      path: z
        .string()
        .regex(/^[A-Za-z0-9_./-]*$/)
        .default("nightmill"),
    })
    .optional(),
});
export type InstanceVault = z.infer<typeof InstanceVault>;

/**
 * Where the key that encrypts stored secrets and backup copies comes from:
 * by default the file `secrets_key`; with `kms`, the file
 * `secrets_key.wrapped`, which only that key service can open.
 */
export const InstanceSecretsKey = z.strictObject({
  kms: z.discriminatedUnion("provider", [
    z.strictObject({
      provider: z.literal("aws"),
      /** A key's ARN, or an alias ARN. */
      key: z.string().regex(/^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:(key|alias)\/[A-Za-z0-9/_-]+$/),
      /** For a VPC endpoint: its https address. */
      endpoint: HttpsUrl.optional(),
    }),
    z.strictObject({
      provider: z.literal("azure"),
      /** `https://<vault>.vault.azure.net/keys/<name>/<version>`: an RSA key. */
      key: HttpsUrl.refine(
        (url) => /^\/keys\/[A-Za-z0-9-]+\/[A-Za-z0-9]+$/.test(new URL(url).pathname),
        "the key's address with its version: https://<vault>.vault.azure.net/keys/<name>/<version>",
      ),
    }),
    z.strictObject({
      provider: z.literal("gcp"),
      key: z
        .string()
        .regex(/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/),
    }),
    z.strictObject({
      provider: z.literal("vault"),
      /** The transit engine's key name; Vault itself is set in `vault`. */
      key: z.string().regex(/^[A-Za-z0-9_.-]+$/),
      mount: z
        .string()
        .regex(/^[a-z0-9_/-]+$/)
        .default("transit"),
    }),
  ]),
});
export type InstanceSecretsKey = z.infer<typeof InstanceSecretsKey>;

/** `nightmill.yaml`: one nightmill instance and the projects it works on. */
/** A registry as images name it: its host, with a port if it has one. */
export const ImageRegistryName = z
  .string()
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/,
    "use the registry's host as images name it, such as `registry.example.com` or `docker.io`",
  );

/** A secret sealed in the browser for one of nightmill's parts (`@nightmill/sdk/sealed`). */
const SealedBlob = z.strictObject({
  v: z.literal(1),
  key: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  data: z.string().regex(/^[A-Za-z0-9_-]{1,20000}$/),
});

export const InstanceConfig = z
  .strictObject({
    database: z
      .strictObject({
        host: z.string().min(1).default("postgres"),
        port: z.int().min(1).max(65535).default(5432),
        name: z.string().min(1).default("nightmill"),
        user: z.string().min(1).default("nightmill"),
        passwordFile: z.string().min(1).default("/run/secrets/postgres_password"),
      })
      .prefault({}),
    /** Plugin secrets, as `<plugin>_<name>` files. */
    secretsDirectory: z.string().min(1).default("/run/secrets"),
    /** The key of stored secrets from a key service (KMS) instead of a file. */
    secretsKey: InstanceSecretsKey.optional(),
    /** HashiCorp Vault: plugin secrets, and the transit key for `secretsKey`. */
    vault: InstanceVault.optional(),
    /** The git copies of the repositories. */
    gitDirectory: z.string().min(1).default("/var/lib/nightmill/git"),
    /** Run bundles, shared with the runner service. */
    bundleDirectory: z.string().min(1).default("/var/lib/nightmill/bundles"),
    /** The deployment's backups, read-only; where there is none, nightmill does not make them. */
    backupDirectory: z.string().min(1).default("/var/lib/nightmill/backups"),
    backups: z
      .strictObject({
        /** Copies of the backups elsewhere, in case the disk is lost. */
        copies: InstanceCopies.optional(),
      })
      .prefault({}),
    recordings: InstanceRecordings.prefault({}),
    sharedStorage: InstanceSharedStorage.optional(),
    /** Whether to ask GitHub for new releases, to tell administrators. It sends nothing about the instance. */
    updates: z.strictObject({ check: z.boolean().default(true) }).prefault({}),
    /** The output of runs. */
    logs: z
      .strictObject({
        directory: z.string().min(1).default("/var/lib/nightmill/logs"),
        maxMegabytesPerRun: z.int().positive().default(20),
        keepDays: z.int().positive().default(90),
      })
      .prefault({}),
    /** The API. Who may reach it is up to the deployment: by default only the host itself. */
    http: z
      .strictObject({
        host: z.string().min(1).default("0.0.0.0"),
        port: z.int().min(1).max(65535).default(8080),
        /** The address people open in their browser. */
        publicUrl: z
          .url({ protocol: /^https?$/ })
          .refine((url) => new URL(url).pathname === "/", "leave out the path")
          .default("http://localhost:7080"),
        /**
         * How many reverse proxies in front to believe about the client's
         * address, in `X-Forwarded-For`; 0 believes none. Only for proxies that
         * set it themselves, or anyone could claim any address.
         */
        trustedProxies: z.int().min(0).max(10).default(0),
      })
      .prefault({}),
    /** Login to the web interface, besides local accounts. */
    login: z.strictObject({ oidc: OidcConfig.optional() }).prefault({}),
    runner: z
      .strictObject({
        socket: z.string().min(1).default("/run/nightmill/runner.sock"),
        tokenFile: z.string().min(1).default("/run/secrets/runner_token"),
        /** Not more than the runner service's `maxConcurrentRuns`. */
        maxConcurrentRuns: z.int().positive().default(4),
      })
      .prefault({}),
    run: z
      .strictObject({
        isolation: z.enum(ISOLATIONS).default("gvisor"),
        cpus: z.number().positive().default(2),
        memoryMb: z.int().positive().default(4096),
        pids: z.int().positive().default(512),
        // The job queue takes a job for abandoned after four hours.
        timeoutSeconds: z
          .int()
          .positive()
          .max(3 * 3600)
          .default(3600),
      })
      .prefault({}),
    orchestrator: z
      .strictObject({
        maxAttempts: z.int().positive().default(DEFAULT_OPTIONS.maxAttempts),
        maxReworkRounds: z.int().nonnegative().default(DEFAULT_OPTIONS.maxReworkRounds),
        maxConflictRounds: z
          .int()
          .nonnegative()
          .default(DEFAULT_OPTIONS.maxConflictRounds ?? 0),
        maxQuestionRounds: z
          .int()
          .nonnegative()
          .default(DEFAULT_OPTIONS.maxQuestionRounds ?? 0),
        /** Times failed tests may send the work back before a human has to step in. */
        maxTestRounds: z
          .int()
          .nonnegative()
          .default(DEFAULT_OPTIONS.maxTestRounds ?? 0),
      })
      .prefault({}),
    /** SCM hosts: plugin name and its settings. */
    scm: z.record(z.string(), PluginSettings).default({}),
    /** The agents a `factory.yaml` can name, such as `developer`. */
    agents: z
      .record(
        Name,
        z.strictObject({
          plugin: z.string(),
          with: PluginSettings.default({}),
          /**
           * Runs the models `plugin` cannot, such as OpenAI's or your own where
           * `plugin` is Claude Code: the agent keeps its name, nightmill picks
           * by the stage's model.
           */
          otherModels: z
            .strictObject({ plugin: z.string(), with: PluginSettings.default({}) })
            .optional(),
          /**
           * The model of a stage with this agent that names none of its own:
           * `<provider>/<model>`, or an alias of the company's models, such as
           * `fast`. Left out: the project's `default`.
           */
          model: z.union([ModelId, Name]).optional(),
          /** How many of its runs go on at once, in all projects together; more wait. */
          maxRuns: z.int().min(1).max(100).optional(),
          /**
           * What the agent is for and how it works, in Markdown: the first thing
           * it reads in each run, before the stage's prompt, which only adds to it.
           */
          instructions: z.string().trim().min(1).max(20_000).optional(),
          /** MCP servers it always has, of those under `policies.mcp`. */
          mcp: z.array(Name).default([]),
          /** Skills it always has, of those under `policies.skills`. */
          skills: z.array(Name).default([]),
        }),
      )
      // As a new installation starts: Claude Code, and OpenCode for other models.
      .default({
        developer: {
          plugin: "claude-code",
          with: { credential: "api-key", maxBudgetUsd: 5 },
          otherModels: { plugin: "opencode", with: {} },
          mcp: [],
          skills: [],
        },
      }),
    /**
     * Logins to private image registries, by registry (`registry.example.com`,
     * with a port if it has one, or `docker.io`), for agents whose image comes
     * from there. The password or token is sealed for the runner in the web
     * interface (Agents → Registries): nightmill passes it on, never reads it.
     */
    imageRegistries: z
      .record(
        ImageRegistryName,
        z.strictObject({
          username: z.string().regex(/^[^\s:]{1,256}$/, "use a user name without spaces or `:`"),
          password: SealedBlob,
        }),
      )
      .default({}),
    /** US dollars per million tokens, by `<provider>/<model>`. For runs that end early. */
    prices: z
      .record(
        z.string().regex(/^[^/\s]+\/\S+$/, "use `<provider>/<model>`"),
        z.strictObject({
          input: Price,
          output: Price,
          cacheRead: Price.optional(),
          cacheWrite: Price.optional(),
          cacheWriteLong: Price.optional(),
        }),
      )
      .default({}),
    /** Network profiles: name and the hosts a stage with it may reach. */
    networks: z
      .record(
        Name,
        z.array(z.string().refine(isEgressHost, "use a hostname or `*.` and a hostname")),
      )
      .default({ npm: ["registry.npmjs.org"] }),
    /** Logins behind the `role:` and `group:` approvers of a `factory.yaml`. */
    approvers: z
      .record(z.string().regex(/^(role|group):\S+$/), z.array(z.string().min(1)).min(1))
      .default({}),
    /** For all projects, setting by setting, as far as their `factory.yaml` says nothing else. */
    risk: RiskInput.optional(),
    /**
     * Where nightmill says that a ticket waits for a person: at a gate, with
     * a question, or blocked. The address is the secret
     * `notifications_<name>`, never here.
     */
    notifications: z
      .record(
        z
          .string()
          .regex(/^[a-z0-9]+(_[a-z0-9]+)*$/, "use lowercase letters, digits and underscores"),
        z.strictObject({
          /** `slack` and `teams`: their incoming webhooks; `webhook`: JSON to any address. */
          kind: z.enum(["slack", "teams", "webhook"]),
          /** Only these projects; left out: all. */
          projects: z.array(z.string()).default([]),
          /**
           * Only these reasons; left out: all of them. `budget`: a budget reaches
           * one of its alerts; `autonomy`: nightmill tightens a project's autonomy.
           */
          events: z
            .array(z.enum(["gate", "question", "blocked", "budget", "autonomy"]))
            .min(1)
            .default(["gate", "question", "blocked", "budget", "autonomy"]),
        }),
      )
      .default({}),
    /**
     * The audit log, sent on as it grows, such as to a SIEM. Only in this
     * file, so that nobody signed in can turn it off or send it elsewhere. The
     * address is the secret `audit_<name>`; `audit_<name>_header` adds a
     * header such as `Authorization: Splunk <token>`, `audit_<name>_signing_key`
     * signs the body.
     */
    audit: z
      .strictObject({
        forward: z
          .record(
            z
              .string()
              .regex(/^[a-z0-9]+(_[a-z0-9]+)*$/, "use lowercase letters, digits and underscores"),
            z.strictObject({
              /** `https`: JSON to an address; `otlp`: OpenTelemetry logs, such as to a collector. */
              kind: z.enum(["https", "otlp"]),
              /** For `https`: one entry a line, an array, or Splunk's HTTP Event Collector. */
              format: z.enum(["ndjson", "json", "splunk"]).default("ndjson"),
            }),
          )
          .refine((targets) => Object.keys(targets).length <= 5, "at most 5")
          .default({}),
      })
      .prefault({}),
    /** What the organization gives its projects: all of them, and those of each project group. */
    policies: z
      .strictObject({
        ...POLICIES,
        /**
         * Projects let off one of the policies' rules, each with a reason, an
         * owner and the day it ends: from then on, the rule counts again.
         */
        exceptions: z.array(PolicyException).max(500).default([]),
        /** What all projects together may spend, besides each project's own budget. */
        budget: BudgetRules.optional(),
        /**
         * Stage packs: git repositories with `stages/*.yaml` and `flows/*.yaml`,
         * at a tag or commit. Projects use their stages as
         * `uses: org://<pack>/<stage>` and their flows as `org://<pack>/<flow>`.
         * Only for all projects: a pack may bring checks and external stages.
         */
        /**
         * Registries, or paths in them, whose images group maintainers may run as
         * `check` stages, pinned by digest. Administrators choose any image.
         */
        checkRegistries: z.array(CheckRegistry).max(50).default([]),
        packs: z
          .record(Name.max(40), StagePack)
          .refine((packs) => Object.keys(packs).length <= 50, "at most 50")
          .default({}),
        /**
         * Project groups, such as `regulated` or `internal-tools`: what their
         * projects get besides what all projects get.
         */
        groups: z
          .record(
            Name,
            z.strictObject({
              description: z.string().trim().max(500).optional(),
              /** Slugs of its projects, as under `projects`. */
              projects: z.array(Name).default([]),
              /**
               * Who may change its flows, library stages and flow policy, as
               * strict as the company's or stricter: `user:<e-mail address>`
               * or `group:<identity provider group>`.
               */
              maintainers: z.array(Maintainer).max(100).default([]),
              ...POLICIES,
              /** What all of its projects together may spend. */
              budget: BudgetRules.optional(),
            }),
          )
          .default({}),
      })
      .prefault({}),
    projects: z.array(ProjectConfig).default([]),
    /**
     * The company roles, such as `product-owner`, in place of nightmill's
     * defaults. `viewer`, `reviewer` and `admin` are always there as well.
     */
    roles: z
      .record(RoleName, RoleDefinitionInput)
      .refine((roles) => Object.keys(roles).every((name) => !Object.hasOwn(BUILT_IN_ROLES, name)), {
        message: "viewer, reviewer and admin are built in and cannot be changed",
      })
      .optional(),
    /** The settings that can also be changed in nightmill itself; see `SETTINGS_KEYS`. */
    settings: z
      .strictObject({
        /**
         * The settings this file sets count, key by key, and cannot be changed in
         * nightmill. For configuration as code. Without it, nightmill stores
         * them once and then reads only its own.
         */
        fromFile: z.boolean().default(false),
        /** Only this file counts: every change in nightmill is refused. Implies `fromFile`. */
        locked: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((config, context) => {
    if (config.secretsKey?.kms.provider === "vault" && config.vault === undefined) {
      context.addIssue({
        code: "custom",
        path: ["secretsKey", "kms"],
        message: "the key is in Vault: set `vault` with its address and how nightmill signs in",
      });
    }
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: "custom", path, message });
    const { assess } = config.risk ?? {};
    if (typeof assess === "object") {
      // Here are no aliases, and each project would fail for an agent that does not exist.
      if (assess.model !== undefined && !assess.model.includes("/")) {
        issue(["risk", "assess", "model"], "use `<provider>/<model>`");
      }
      if (assess.agent !== undefined && !(assess.agent in config.agents)) {
        issue(["risk", "assess", "agent"], "name one of the agents under `agents`");
      }
    }
    // An agent's model by alias needs the company's alias: projects may have none of their own.
    for (const [name, agent] of Object.entries(config.agents)) {
      if (agent.model === undefined || agent.model.includes("/")) continue;
      if (!Object.hasOwn(config.policies.models.aliases, agent.model)) {
        issue(
          ["agents", name, "model"],
          `there is no model alias \`${agent.model}\` under \`policies.models.aliases\`: use one, or \`<provider>/<model>\``,
        );
      }
    }
    // What an agent always has comes from the company's policies: an agent
    // runs in every project, a group's servers and skills are for its projects.
    for (const [name, agent] of Object.entries(config.agents)) {
      agent.mcp.forEach((server, index) => {
        if (!config.policies.mcp.includes(server)) {
          issue(
            ["agents", name, "mcp", index],
            `there is no MCP server \`${server}\` under \`policies.mcp\``,
          );
        }
      });
      agent.skills.forEach((skill, index) => {
        if (!Object.hasOwn(config.policies.skills, skill)) {
          issue(
            ["agents", name, "skills", index],
            `there is no skill \`${skill}\` under \`policies.skills\``,
          );
        }
      });
    }
    // Who gets a role names one that exists, or nobody would get it.
    const roleNames = new Set([
      ...Object.keys(config.roles ?? DEFAULT_ROLES),
      ...Object.keys(BUILT_IN_ROLES),
    ]);
    const unknownRoles = (
      rules: Record<string, unknown> | undefined,
      path: (string | number)[],
    ) => {
      for (const name of Object.keys(rules ?? {})) {
        if (!roleNames.has(name))
          issue([...path, name], `there is no role \`${name}\` under \`roles\``);
      }
    };
    unknownRoles(config.login.oidc?.roles, ["login", "oidc", "roles"]);
    config.projects.forEach((project, index) => {
      unknownRoles(project.roles, ["projects", index, "roles"]);
    });
    const slugs = new Set<string>();
    config.projects.forEach((project, index) => {
      if (slugs.has(project.slug)) issue(["projects", index, "slug"], "is used twice");
      slugs.add(project.slug);
      const names = Object.keys(config.scm);
      if (project.scm === undefined ? names.length !== 1 : !names.includes(project.scm)) {
        issue(["projects", index, "scm"], "name one of the hosts under `scm`");
      }
      const seen = new Set([project.repository]);
      for (const [name, other] of Object.entries(project.repositories)) {
        const path = ["projects", index, "repositories", name];
        if (other.scm !== undefined && !names.includes(other.scm)) {
          issue([...path, "scm"], "name one of the hosts under `scm`");
        }
        if (seen.has(other.repository)) {
          issue([...path, "repository"], "is the project's already");
        }
        seen.add(other.repository);
      }
    });
    // `org://<name>` must say which entry it means, wherever in the policies it is.
    for (const kind of ["principles", "skills"] as const) {
      const seen = new Set(Object.keys(config.policies[kind]));
      for (const [group, { [kind]: entries }] of Object.entries(config.policies.groups)) {
        for (const name of Object.keys(entries)) {
          if (seen.has(name)) {
            issue(
              ["policies", "groups", group, kind, name],
              "is a name in the policies already: use another",
            );
          }
          seen.add(name);
        }
      }
    }
    for (const [group, { projects }] of Object.entries(config.policies.groups)) {
      projects.forEach((slug, index) => {
        if (!slugs.has(slug)) {
          issue(
            ["policies", "groups", group, "projects", index],
            `there is no project \`${slug}\``,
          );
        }
      });
    }
    const exempted = new Set<string>();
    config.policies.exceptions.forEach(({ project, rule }, index) => {
      if (!slugs.has(project)) {
        issue(["policies", "exceptions", index, "project"], `there is no project \`${project}\``);
      }
      const key = `${project} ${rule}`;
      if (exempted.has(key)) issue(["policies", "exceptions", index], "is there twice");
      exempted.add(key);
    });
  });
export type InstanceConfig = z.infer<typeof InstanceConfig>;
export type PoliciesContent = Omit<
  InstanceConfig["policies"],
  "groups" | "exceptions" | "packs" | "checkRegistries"
>;
export type PolicyException = z.infer<typeof PolicyException>;

/** Whether an exception still counts on `now`: until the end of its last day, in UTC. */
export function exceptionActive(exception: PolicyException, now: Date): boolean {
  return now.toISOString().slice(0, 10) <= exception.expires;
}

/**
 * What the policies give one project: what all projects get, and what its
 * project groups give. Lists add up; of the minimums, the strictest counts.
 */
export function policiesFor(
  policies: InstanceConfig["policies"],
  slug: string,
  now = new Date(),
): PoliciesContent & { groups: string[]; exceptions: PolicyException[] } {
  const own = policies.exceptions.filter(
    (exception) => exception.project === slug && exceptionActive(exception, now),
  );
  const merged = mergedPolicies(policies, slug);
  return own.length === 0
    ? { ...merged, exceptions: [] }
    : { ...exempt(merged, own), exceptions: own };
}

/** The policies without the rules its exceptions let the project off. */
function exempt<L extends PoliciesContent>(policies: L, exceptions: readonly PolicyException[]): L {
  const off = new Set(exceptions.map(({ rule }) => rule));
  const named = (kind: string) =>
    new Set(
      [...off]
        .filter((rule) => rule.startsWith(`${kind}:`))
        .map((rule) => rule.slice(kind.length + 1)),
    );
  const [principles, skills, stages, checks, networks] = [
    "principle",
    "skill",
    "stage",
    "check",
    "network",
  ].map(named) as [Set<string>, Set<string>, Set<string>, Set<string>, Set<string>];
  const notRequired = <E extends { required: boolean }>(
    entries: Record<string, E>,
    names: Set<string>,
  ) =>
    Object.fromEntries(
      Object.entries(entries).map(([name, entry]) => [
        name,
        names.has(name) ? { ...entry, required: false } : entry,
      ]),
    );
  const { minimum, flowPolicy: _, ...rest } = policies;
  return {
    ...(rest as L),
    // Let off the flow policy, the project chooses its flows as it likes.
    ...(!off.has("flow") &&
      policies.flowPolicy !== undefined && { flowPolicy: policies.flowPolicy }),
    principles: notRequired(policies.principles, principles),
    skills: notRequired(policies.skills, skills),
    minimum: {
      ...minimum,
      ...(off.has("gate") && { gate: "auto" as const }),
      ...(off.has("autoApprove") && { autoApprove: "medium" as const }),
      ...(off.has("autoMerge") && { autoMerge: true }),
      stages: minimum.stages.filter((stage) => !stages.has(stage)),
      library: minimum.library.filter((stage) => !stages.has(stage)),
      suites: Object.fromEntries(
        Object.entries(minimum.suites).filter(([name]) => !checks.has(name)),
      ),
      ...(minimum.networks !== undefined && {
        networks: [...new Set([...minimum.networks, ...networks])],
      }),
    },
  };
}

function mergedPolicies(
  policies: InstanceConfig["policies"],
  slug: string,
): PoliciesContent & { groups: string[] } {
  const groups = Object.entries(policies.groups)
    .filter(([, group]) => group.projects.includes(slug))
    .sort(([a], [b]) => a.localeCompare(b));
  const parts: PoliciesContent[] = [policies, ...groups.map(([, group]) => group)];
  const approve = ["none", "low", "medium"] as const;
  const limiting = groups.filter(([, group]) => group.models.allowed.length > 0);
  return {
    groups: groups.map(([name]) => name),
    // A group's limit is over all of its projects: see `runRulesFor`.
    runs: policies.runs,
    // Merged level by level: see `costRulesFor`.
    costs: policies.costs,
    // The same: see `autonomyRulesFor`.
    autonomy: policies.autonomy,
    models: {
      // Of two groups with the same alias, the one later by name.
      aliases: Object.assign({}, ...parts.map((part) => part.models.aliases)),
      fallbacks: Object.assign({}, ...parts.map((part) => part.models.fallbacks)),
      // The groups' lists replace the company's; the merged result keeps one, see `modelLimitsFor`.
      allowed: limiting.length > 0 ? [] : policies.models.allowed,
    },
    principles: Object.assign({}, ...parts.map((part) => part.principles)),
    skills: Object.assign({}, ...parts.map((part) => part.skills)),
    mcp: [...new Set(parts.flatMap((part) => part.mcp))],
    registries: [...new Set(parts.flatMap((part) => part.registries))],
    // Of two groups with a stage of the same name, the one later by name.
    stages: Object.assign({}, ...parts.map((part) => part.stages)),
    // Each stage's versions from the scope its stage comes from.
    stageVersions: Object.assign(
      {},
      ...parts.map((part) =>
        Object.fromEntries(
          Object.keys(part.stages).map((name) => [name, part.stageVersions[name] ?? []]),
        ),
      ),
    ),
    flows: Object.assign({}, ...parts.map((part) => part.flows)),
    ...flowPolicyOf(parts),
    minimum: {
      gate: parts.some((part) => part.minimum.gate === "review") ? "review" : "auto",
      autoApprove:
        approve[Math.min(...parts.map((part) => approve.indexOf(part.minimum.autoApprove)))] ??
        "none",
      autoMerge: parts.every((part) => part.minimum.autoMerge),
      stages: [...new Set(parts.flatMap((part) => part.minimum.stages))],
      library: [...new Set(parts.flatMap((part) => part.minimum.library))],
      // Of two with the same name, the one of the group later by name.
      suites: Object.assign({}, ...parts.map((part) => part.minimum.suites)),
      ...strictestNetworks(parts.map((part) => part.minimum.networks)),
      fixedAgents: parts.some((part) => part.minimum.fixedAgents),
    },
  };
}

/**
 * The flow policy of a project: its groups' replace the company's; of
 * several groups, the strictest, and of those the one later by name.
 */
function flowPolicyOf(parts: readonly PoliciesContent[]): { flowPolicy?: FlowPolicyContent } {
  const [company, ...groups] = parts;
  const set = groups.flatMap((group) => (group.flowPolicy ? [group.flowPolicy] : []));
  const strictness = { open: 0, choose: 1, enforced: 2 } as const;
  const chosen =
    set.length === 0
      ? company?.flowPolicy
      : set.reduce((a, b) => (strictness[b.mode] >= strictness[a.mode] ? b : a));
  return chosen === undefined ? {} : { flowPolicy: chosen };
}
type FlowPolicyContent = NonNullable<PoliciesContent["flowPolicy"]>;

/** Only the profiles every list that is there allows; no list: any. */
function strictestNetworks(lists: (string[] | undefined)[]): { networks?: string[] } {
  const given = lists.filter((list): list is string[] => list !== undefined);
  if (given.length === 0) return {};
  const [first = [], ...rest] = given;
  return { networks: first.filter((profile) => rest.every((list) => list.includes(profile))) };
}

/**
 * The models of one project: its own aliases before those of its groups and
 * the company. Of the lists of allowed models, the most specific counts: the
 * project's; else each of its groups'; else the company's.
 */
export function modelsFor(
  config: Pick<InstanceConfig, "policies" | "projects">,
  slug: string,
): { aliases: Record<string, string>; allowed: string[][]; fallbacks: Record<string, string[]> } {
  const policies = policiesFor(config.policies, slug);
  const own = config.projects.find((project) => project.slug === slug)?.models;
  const groups = policies.groups
    .map((name) => config.policies.groups[name]?.models.allowed ?? [])
    .filter((list) => list.length > 0);
  const allowed =
    own !== undefined && own.allowed.length > 0
      ? [own.allowed]
      : groups.length > 0
        ? groups
        : config.policies.models.allowed.length > 0
          ? [config.policies.models.allowed]
          : [];
  return {
    aliases: { ...policies.models.aliases, ...own?.aliases },
    allowed,
    fallbacks: { ...policies.models.fallbacks, ...own?.fallbacks },
  };
}

/** The budgets above a project that its runs count against: its groups', and that of all projects. */
export function sharedBudgetsFor(
  config: Pick<InstanceConfig, "policies">,
  slug: string,
): SharedBudget[] {
  return allSharedBudgets(config).filter(
    ({ projects }) => projects === null || projects.includes(slug),
  );
}

/** Every budget above projects: of all projects, then each group's. */
export function allSharedBudgets(config: Pick<InstanceConfig, "policies">): SharedBudget[] {
  const { budget, groups } = config.policies;
  return [
    ...(budget === undefined ? [] : [{ scope: "all projects", budget, projects: null }]),
    ...Object.entries(groups).flatMap(([name, group]) =>
      group.budget === undefined
        ? []
        : [{ scope: `group ${name}`, budget: group.budget, projects: group.projects }],
    ),
  ];
}

/** A limit of runs at once, over one project or all of a group's. */
export interface RunLimit {
  /** Such as `shop` or `group web`, to say why a run waits. */
  scope: string;
  max: number;
  /** The slugs of the projects whose runs count. */
  projects: string[];
}

/**
 * A project's cost limit per ticket and factor for unusual costs, in micro-USD
 * and as a number; null: none. Each is its own if set, else the strictest of
 * its groups' that set it, else the policies', else the default.
 */
/**
 * When the project's autonomy is tightened: its own settings, else the
 * strictest of its groups' (the lowest rate, the shortest window; `null`
 * only if all of them turn it off), else the policies', else the defaults.
 */
export function autonomyRulesFor(
  config: Pick<InstanceConfig, "policies" | "projects">,
  slug: string,
): { failureRate: number | null; reworkRate: number | null; window: number } {
  const own = config.projects.find((project) => project.slug === slug)?.autonomy;
  const groups = policiesFor(config.policies, slug).groups.flatMap((name) => {
    const group = config.policies.groups[name];
    return group === undefined ? [] : [group.autonomy];
  });
  const rate = (key: "failureRate" | "reworkRate"): number | null => {
    if (own?.[key] !== undefined) return own[key];
    const set = groups.map((rules) => rules[key]).filter((value) => value !== undefined);
    if (set.length > 0) {
      const limits = set.filter((value) => value !== null);
      return limits.length > 0 ? Math.min(...limits) : null;
    }
    const policies = config.policies.autonomy[key];
    return policies !== undefined ? policies : DEFAULT_AUTONOMY[key];
  };
  const windows = groups.flatMap((rules) => (rules.window === undefined ? [] : [rules.window]));
  const window =
    own?.window ??
    (windows.length > 0 ? Math.min(...windows) : undefined) ??
    config.policies.autonomy.window ??
    DEFAULT_AUTONOMY.window;
  return { failureRate: rate("failureRate"), reworkRate: rate("reworkRate"), window };
}

export function costRulesFor(
  config: Pick<InstanceConfig, "policies" | "projects">,
  slug: string,
): { ticketMicroUsd: number | null; unusual: number | null } {
  const own = config.projects.find((project) => project.slug === slug)?.costs;
  const groups = policiesFor(config.policies, slug).groups.flatMap((name) => {
    const group = config.policies.groups[name];
    return group === undefined ? [] : [group.costs];
  });
  const pick = (key: keyof CostRules): number | null => {
    if (own?.[key] !== undefined) return own[key];
    const set = groups.map((costs) => costs[key]).filter((value) => value !== undefined);
    if (set.length > 0) {
      const limits = set.filter((value) => value !== null);
      return limits.length > 0 ? Math.min(...limits) : null;
    }
    const policies = config.policies.costs[key];
    return policies !== undefined ? policies : DEFAULT_COSTS[key];
  };
  const ticketUsd = pick("ticketUsd");
  return {
    ticketMicroUsd: ticketUsd === null ? null : Math.round(ticketUsd * 1_000_000),
    unusual: pick("unusual"),
  };
}

/**
 * The limits a project's runs have to fit in: its own, else the policies' for
 * each project; and those of each of its groups, for all their projects
 * together. Its priority: its own, else the highest of its groups', else the
 * policies'.
 */
export function runRulesFor(
  config: Pick<InstanceConfig, "policies" | "projects">,
  slug: string,
): { limits: RunLimit[]; priority: RunPriority } {
  const own = config.projects.find((project) => project.slug === slug)?.runs;
  const groups = policiesFor(config.policies, slug).groups.flatMap((name) => {
    const group = config.policies.groups[name];
    return group === undefined ? [] : [{ name, group }];
  });
  const max = own?.max ?? config.policies.runs.max;
  const limits: RunLimit[] = [
    ...(max === undefined ? [] : [{ scope: slug, max, projects: [slug] }]),
    ...groups.flatMap(({ name, group }) =>
      group.runs.max === undefined
        ? []
        : [{ scope: `group ${name}`, max: group.runs.max, projects: group.projects }],
    ),
  ];
  const ofGroups = groups
    .map(({ group }) => group.runs.priority)
    .filter((priority) => priority !== undefined)
    .sort((a, b) => RUN_PRIORITIES.indexOf(a) - RUN_PRIORITIES.indexOf(b))[0];
  return {
    limits,
    priority: own?.priority ?? ofGroups ?? config.policies.runs.priority ?? "normal",
  };
}

/**
 * What can be set in nightmill itself as well as in `nightmill.yaml`. The rest
 * is needed before the database is reached, or says where the process finds
 * its files, and is only in the file.
 */
export const SETTINGS_KEYS = [
  "login",
  "run",
  "orchestrator",
  "scm",
  "agents",
  "imageRegistries",
  "prices",
  "networks",
  "approvers",
  "risk",
  "projects",
  "roles",
  "backups",
  "recordings",
  "policies",
  "updates",
  "notifications",
] as const;
export type SettingsKey = (typeof SETTINGS_KEYS)[number];

export function isSettingsKey(key: string): key is SettingsKey {
  return (SETTINGS_KEYS as readonly string[]).includes(key);
}

export type RawConfig = Record<string, unknown>;

/** Settings renamed before 1.0, by their old names: still read, under the new ones. */
export const RENAMED_SETTINGS: Readonly<Record<string, SettingsKey>> = { library: "policies" };

/**
 * `raw` with each renamed setting under its new name; `onOld` hears of each
 * old name found. Both names at once are refused: which would count is unclear.
 */
export function withNewNames(
  raw: RawConfig,
  onOld?: (old: string, now: SettingsKey) => void,
): RawConfig {
  let result = raw;
  for (const [old, now] of Object.entries(RENAMED_SETTINGS)) {
    if (!Object.hasOwn(result, old)) continue;
    if (Object.hasOwn(result, now)) {
      throw new Error(`\`${old}\` is the old name of \`${now}\`: keep only \`${now}\``);
    }
    const { [old]: value, ...rest } = result;
    result = { ...rest, [now]: value };
    onOld?.(old, now);
  }
  return result;
}

/**
 * `nightmill.yaml` as it is written, before defaults, with renamed settings
 * under their new names; an empty file is an empty mapping.
 */
export async function readConfigFile(
  path: string,
  onOld?: (old: string, now: SettingsKey) => void,
): Promise<RawConfig> {
  const raw: unknown = parse(await readFile(path, "utf8")) ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${path} is not valid: it must be a mapping of settings`);
  }
  try {
    return withNewNames(raw as RawConfig, onOld);
  } catch (error) {
    throw new Error(`${path} is not valid: ${(error as Error).message}`);
  }
}

/** Checks a configuration; the error lists every problem with its path. */
export function parseInstanceConfig(raw: RawConfig, source: string): InstanceConfig {
  const result = InstanceConfig.safeParse(raw);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`${source} is not valid:\n${problems.join("\n")}`);
}

/** Reads and checks `nightmill.yaml` on its own, without the settings changed in nightmill. */
export async function readInstanceConfig(path: string): Promise<InstanceConfig> {
  return parseInstanceConfig(await readConfigFile(path), path);
}
