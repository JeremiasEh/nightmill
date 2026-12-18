import { readFile } from "node:fs/promises";
import { DEFAULT_OPTIONS, RiskInput } from "@nightmill/core";
import { ISOLATIONS, isEgressHost } from "@nightmill/sdk";
import { parse } from "yaml";
import { z } from "zod";

const Name = z
  .string()
  .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes");
const PluginSettings = z.record(z.string(), z.unknown());

const RoleRule = z
  .string()
  .regex(/^(group:.+|user:[^\s@]+@[^\s@]+|everyone)$/, "use `group:`, `user:` or `everyone`");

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
  roles: z
    .strictObject({
      viewer: z.array(RoleRule).optional(),
      reviewer: z.array(RoleRule).optional(),
      admin: z.array(RoleRule).optional(),
    })
    .refine((roles) => Object.values(roles).some((rules) => rules?.length), "give someone a role"),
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

const Price = z.number().nonnegative();

const ProjectConfig = z.strictObject({
  slug: Name,
  name: z.string().min(1).optional(),
  /** `<host>/<path>`, such as `github.com/acme/shop`. */
  repository: z
    .string()
    .regex(/^[a-z0-9.-]+(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){2,}$/, "use `<host>/<owner>/<name>`")
    .refine((value) => !value.endsWith(".git"), "leave out `.git`"),
  /** Name under `scm`. May be left out if there is only one. */
  scm: z.string().optional(),
  tracker: z
    .strictObject({ plugin: z.string(), with: PluginSettings.default({}) })
    .default({ plugin: "git", with: {} }),
  /** Path of the pipeline definition in the repository. */
  factory: z.string().min(1).default("factory.yaml"),
  /** MCP servers its `factory.yaml` may name. How to reach them is in `egress.json`. */
  mcp: z.array(Name).default([]),
  /** In US dollars, per calendar day and month in UTC. No new run starts once one is used up. */
  budget: z
    .strictObject({
      dayUsd: z.number().positive().optional(),
      monthUsd: z.number().positive().optional(),
    })
    .refine(({ dayUsd, monthUsd }) => dayUsd !== undefined || monthUsd !== undefined, {
      message: "set `dayUsd`, `monthUsd` or both",
    })
    .optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/** `nightmill.yaml`: one nightmill instance and the projects it works on. */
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
    /** The git copies of the repositories. */
    gitDirectory: z.string().min(1).default("/var/lib/nightmill/git"),
    /** Run bundles, shared with the runner service. */
    bundleDirectory: z.string().min(1).default("/var/lib/nightmill/bundles"),
    /** The deployment's backups, read-only; where there is none, nightmill does not make them. */
    backupDirectory: z.string().min(1).default("/var/lib/nightmill/backups"),
    backups: z
      .strictObject({
        /** Copies of the backups elsewhere, in case the disk is lost. */
        copies: z
          .strictObject({
            s3: S3Copies,
            /** The latest so many are kept there. */
            keep: z.int().positive().max(1000).default(30),
          })
          .optional(),
      })
      .prefault({}),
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
      })
      .prefault({}),
    /** SCM hosts: plugin name and its settings. */
    scm: z.record(z.string(), PluginSettings).default({}),
    /** The agents a `factory.yaml` can name, such as `developer`. */
    agents: z
      .record(Name, z.strictObject({ plugin: z.string(), with: PluginSettings.default({}) }))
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
      .default({}),
    /** Logins behind the `role:` and `group:` approvers of a `factory.yaml`. */
    approvers: z
      .record(z.string().regex(/^(role|group):\S+$/), z.array(z.string().min(1)).min(1))
      .default({}),
    /** For all projects, setting by setting, as far as their `factory.yaml` says nothing else. */
    risk: RiskInput.optional(),
    /** What the organization gives its projects. */
    library: z
      .strictObject({
        /**
         * Guidelines for the agents. A required one goes to every project; the
         * others to those whose `factory.yaml` names `org://<name>` in `principles`,
         * or has `extends: org://defaults`.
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
        /**
         * Skills the agents may use, as Claude Code skills: a required one in
         * every project; the others where `factory.yaml` names `org://<name>` in
         * `skills`, or has `extends: org://defaults`.
         */
        /**
         * MCP servers every project may name in its `factory.yaml`, besides those
         * under its own `mcp`. How to reach them is in `egress.json`.
         */
        mcp: z.array(Name).default([]),
        /**
         * What no project's `factory.yaml` can go below. The defaults allow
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
          })
          .prefault({}),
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
      })
      .prefault({}),
    projects: z.array(ProjectConfig).default([]),
    /** The settings that can also be changed in nightmill itself; see `SETTINGS_KEYS`. */
    settings: z
      .strictObject({
        /** Only this file counts: changes in nightmill are refused. For configuration as code. */
        locked: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((config, context) => {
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
    const slugs = new Set<string>();
    config.projects.forEach((project, index) => {
      if (slugs.has(project.slug)) issue(["projects", index, "slug"], "is used twice");
      slugs.add(project.slug);
      const names = Object.keys(config.scm);
      if (project.scm === undefined ? names.length !== 1 : !names.includes(project.scm)) {
        issue(["projects", index, "scm"], "name one of the hosts under `scm`");
      }
    });
  });
export type InstanceConfig = z.infer<typeof InstanceConfig>;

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
  "prices",
  "networks",
  "approvers",
  "risk",
  "projects",
  "backups",
  "library",
] as const;
export type SettingsKey = (typeof SETTINGS_KEYS)[number];

export function isSettingsKey(key: string): key is SettingsKey {
  return (SETTINGS_KEYS as readonly string[]).includes(key);
}

export type RawConfig = Record<string, unknown>;

/** `nightmill.yaml` as it is written, before defaults; an empty file is an empty mapping. */
export async function readConfigFile(path: string): Promise<RawConfig> {
  const raw: unknown = parse(await readFile(path, "utf8")) ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${path} is not valid: it must be a mapping of settings`);
  }
  return raw as RawConfig;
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
