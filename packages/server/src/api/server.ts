import { randomBytes } from "node:crypto";
import cookie from "@fastify/cookie";
import {
  answersFeedback,
  BUILTIN_CHECKS,
  BUILTIN_FLOWS,
  BUILTIN_STAGES,
  type BuiltinFlow,
  checkFlow,
  checkLibraryStage,
  deployName,
  type ExternalSystem,
  externalSystemOf,
  type FactoryConfig,
  flowPicture,
  GATE_KINDS,
  gateKindOf,
  gatePrincipals,
  givenBackFeedback,
  ownCheckStages,
  ownPipeline,
  previewUrl,
  TICKET_STATUSES,
  type TicketEvent,
  type TicketState,
  whyNotTaken,
  withFlowAgent,
} from "@nightmill/core";
import { recordingType } from "@nightmill/git";
import { appManifest, convertManifest, newAppUrl } from "@nightmill/scm-github";
import {
  type Logger,
  type ModelAccess,
  ModelAccessError,
  Secret,
  type WebhookDelivery,
  WebhookRefused,
} from "@nightmill/sdk";
import { imageRegistry } from "@nightmill/sdk/sealed";
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { TicketStore } from "../engine/store.js";
import type { AutonomyView } from "../factory/autonomy.js";
import { BUDGET_PERIODS, type Budget, budgetStatus, spentBy } from "../factory/budget.js";
import { type Changes, NoChangesError } from "../factory/changes.js";
import { readDelivery } from "../factory/delivery.js";
import {
  type EvalInput,
  EvalRefusedError,
  MAX_REPLAYS,
  readEvals,
  readQuality,
} from "../factory/evals.js";
import { canonicalJson, type EvidenceSigner, type SignedEvidence } from "../factory/evidence.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../factory/external.js";
import { branchSegment } from "../factory/factory.js";
import { dismissFailure, FailureRefused, readFailure, reportFailure } from "../factory/failures.js";
import { followUpAbout } from "../factory/follow-ups.js";
import { LIST_PRICES } from "../factory/price-list.js";
import { defaultPriceOf, priceOf } from "../factory/prices.js";
import { type Readiness, readinessAbout } from "../factory/readiness.js";
import { resolveApprovers } from "../factory/resolve.js";
import type { RunLogs } from "../factory/run-logs.js";
import type { StopScope, Stops } from "../factory/stops.js";
import {
  AGENT_KINDS,
  AGENT_VERSIONS,
  AgentChange,
  AgentSettingsError,
  agentsView,
  changeAgent,
  missingImages,
  removeAgent,
} from "../instance/agent-settings.js";
import type { BackupCopies } from "../instance/backup-copies.js";
import {
  allSharedBudgets,
  BuiltinStages,
  CheckRegistry,
  COPY_KINDS,
  type CopyKind,
  DEFAULT_AUTONOMY,
  DEFAULT_COSTS,
  EXCEPTION_RULE,
  exceptionActive,
  fromCheckRegistry,
  ImageRegistryName,
  type InstanceConfig,
  InstanceCopies,
  InstanceRecordings,
  looserFlowPolicy,
  Maintainer,
  maintains,
  OidcConfig,
  type PoliciesContent,
  RoleDefinitionInput,
  SETTINGS_KEYS,
  StagePack,
} from "../instance/config.js";
import {
  COPY_SECRETS,
  copyTarget,
  copyWhere,
  type StorageSettings,
} from "../instance/copy-targets.js";
import { FactoryChange } from "../instance/factory-edit.js";
import type { NeededSecret } from "../instance/needed-secrets.js";
import { type LoadedPack, type PackContent, packChanges } from "../instance/packs.js";
import {
  NewProject,
  ProjectChange,
  type ProjectSetup,
  ProjectSetupError,
} from "../instance/project-setup.js";
import { currentVersion, factoryOptions, scopeFactoryOptions } from "../instance/projects.js";
import { S3Error } from "../instance/s3.js";
import { type SecretStore, SecretStoreError } from "../instance/secrets.js";
import {
  checkPassphrase,
  MAX_PASSPHRASE,
  type SecretFile,
  SecretsFileError,
  sealSecrets,
} from "../instance/secrets-export.js";
import { SettingsError, type SettingsStore } from "../instance/settings.js";
import type { UpdateCheck } from "../instance/updates.js";
import {
  newSpanId,
  newTraceId,
  now,
  parseTraceparent,
  SPAN_KIND,
  type Tracer,
} from "../telemetry.js";
import { type Account, AccountError, type Accounts, BusyError } from "./accounts.js";
import { type Alert, alertCause, MAX_ALERTS, readAlerts, sentrySigned } from "./alerts.js";
import { type Actor, audit, exportAudit, readAudit, verifyAudit } from "./audit.js";
import type { AuditForwardStatus } from "./audit-forward.js";
import { CliLogins, CliLoginsBusy } from "./cli-logins.js";
import { answerMcp, type CallApi } from "./mcp.js";
import { HttpMetrics, readMetrics } from "./metrics.js";
import { OAuthProblem, OAuthStore, tokenNameFor } from "./oauth.js";
import { LoginError, Oidc, type OidcSettings } from "./oidc.js";
import { Onboarding, OnboardingUpdate } from "./onboarding.js";
import { collectRoutes, openApiOf, type RouteDoc } from "./openapi.js";
import { type Pages, servePages } from "./pages.js";
import type { WebPush } from "./push.js";
import {
  type AgentOf,
  csvField,
  decodeTicketCursor,
  type ProjectTask,
  readCostRows,
  readCosts,
  readProjects,
  readRunLog,
  readTasks,
  readTicket,
  readTickets,
} from "./reads.js";
import {
  BUILT_IN_ROLES,
  includesRole,
  type Permissions,
  ROLE_NAME,
  ROLES,
  type Role,
  RoleCatalog,
  type RoleRules,
  rolesFor,
  together,
} from "./roles.js";
import { registerScim } from "./scim.js";
import type { ScimDirectory } from "./scim-directory.js";
import { SetupCode, SetupCodeError } from "./setup.js";
import { ApiTokens, MAX_TOKEN_DAYS, TOKEN_NAME, TokenProblem } from "./tokens.js";
import type {
  AgentsView,
  BackupsView,
  BackupView,
  ComplianceView,
  DeliveryView,
  FlowCheckView,
  LoginProblem,
  LoginView,
  NewPasswordView,
  NotificationChannelView,
  PackPreviewView,
  PoliciesContentView,
  PoliciesPreviewView,
  PoliciesView,
  PricesView,
  RecordingsSetupView,
  RecordingsSummary,
  RegistriesView,
  RolesView,
  SessionView,
  SettingsVersionView,
  SharedBudgetView,
  TicketDetailView,
  TicketView,
  UpdatesView,
  UserView,
} from "./types.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Answers without a login. Everything else needs one. */
    public?: boolean;
    /** The role it takes. A route that changes something has to name one. */
    role?: Role;
    /**
     * The role is the one in the route's project: of `:slug`, or of the
     * ticket `:id`. A project's `roles` may give more there than elsewhere.
     */
    inProject?: boolean;
    /** Besides the role, the project group's maintainers reach it: see its preHandler. */
    groupMaintainers?: boolean;
  }
  interface FastifyRequest {
    account: Account | null;
    /** When the request came, and the trace it continues. */
    trace: { start: bigint; traceId: string; parentSpanId?: string } | null;
  }
}

export interface ApiOptions {
  /**
   * Takes a webhook delivery for the SCM host of that name. False if there is
   * no such host, or it takes none; throws a WebhookRefused if the delivery
   * is not the host's.
   */
  webhook?: ((scm: string, delivery: WebhookDelivery) => Promise<boolean>) | undefined;
  pool: Pool;
  store: TicketStore;
  accounts: Accounts;
  /** Login at an OpenID Connect provider, if there is one. */
  oidc?: Oidc | undefined;
  logs: RunLogs;
  agent: AgentOf;
  /** Users and groups an identity provider keeps through SCIM, and its token. */
  scim?: { directory: ScimDirectory; token: () => Promise<Secret | undefined> } | undefined;
  /** The client secret of the Sentry integration that sends alerts, if there is one. */
  sentrySecret?: (() => Promise<Secret | undefined>) | undefined;
  /**
   * Tries an `external` stage's system without changing anything there; says
   * what it found, or throws why it failed.
   */
  testStage?: (name: string, system: ExternalSystem) => Promise<string>;
  /** The stage packs: as the server read them, and to read one at another ref. */
  packs?: {
    list(): LoadedPack[];
    read(
      name: string,
      repository: string,
      ref: string,
      scm: string | undefined,
    ): Promise<{ commit: string; content: PackContent }>;
    tags(repository: string, scm: string | undefined): Promise<{ name: string; commit: string }[]>;
  };
  /** Takes the signed answer of an `external` stage's system, for its run. */
  stageAnswer?: (
    runId: string,
    delivery: { timestamp?: string; signature?: string; body: Buffer },
  ) => Promise<{ ok: true } | { ok: false; status: 400 | 401 | 409; reason: string }>;
  /** Sends a span for each API request, if traces are sent anywhere. */
  tracer?: Tracer | undefined;
  /** Each project's `roles`, by slug, as in `nightmill.yaml`. */
  projectRoles?: (() => Readonly<Record<string, RoleRules>>) | undefined;
  /** The logins behind `role:` and `group:`, as in `nightmill.yaml`. */
  approvers: Readonly<Record<string, readonly string[]>>;
  /** Whether a project is still in `nightmill.yaml`. */
  isConfigured: (slug: string) => boolean;
  /** A project's budget in `nightmill.yaml`, if it has one. */
  budgetOf: (slug: string) => Budget | undefined;
  /** A configured project's autonomy as it stands; undefined if it cannot be read. */
  autonomyOf?: (slug: string) => Promise<AutonomyView | undefined>;
  /** How ready a configured project's repository is for nightmill; undefined if it is not configured. */
  readinessOf?: (slug: string) => Promise<Readiness | undefined>;
  /** Gives a tightened project its autonomy back; false if it was not tightened. */
  restoreAutonomy?: (slug: string, userId: string) => Promise<boolean>;
  /** The tasks of all configured projects. */
  tasks: () => Promise<ProjectTask[]>;
  /** What the organization's minimum gates change in each project. */
  limited?: () => Promise<{ orgId: string; slug: string; notes: string[] }[]>;
  /** Each project against the policies' rules, read again. */
  compliance?: (
    /** The settings to check against, for a preview; those that count without. */
    config?: InstanceConfig,
  ) => Promise<(Omit<ComplianceView, "project"> & { orgId: string; slug: string })[]>;
  /** The models each project uses. */
  models?: () => Promise<{ orgId: string; slug: string; models: string[] }[]>;
  /** Which agents each project's factory.yaml names. */
  agentsInUse?: () => Promise<{ slug: string; agents: string[] }[]>;
  /** Repeats earlier runs to compare them. Throws `EvalRefusedError` if that cannot be done. */
  startEval: (projectId: string, input: EvalInput, userId: string) => Promise<{ eval: string }>;
  /** A ticket's changes for its review. Throws `NoChangesError` if there are none. */
  readChanges: (projectId: string, ticketId: string, since?: string) => Promise<Changes>;
  /** Emergency stops, and what they act on; without, there are none. */
  emergency?: {
    stops: Stops;
    /** Whether there is such a project group or project. */
    known: (scope: "group" | "project", name: string) => boolean;
    /** Stops what runs now where a stop covers; how many it stopped. */
    stopRuns: (scope: StopScope, name: string) => Promise<number>;
  };
  /** Web Push to people's own browsers and phones; none without. */
  push?: WebPush;
  /** Where nightmill tells that tickets wait, and a test message to one. */
  notifications?: {
    channels: () => NotificationChannelView[];
    /** Throws, saying why, if the message does not get there. */
    test: (name: string) => Promise<void>;
  };
  /** A ticket's evidence package, signed if the instance can; undefined if there is no such ticket. */
  readEvidence?: (projectId: string, ticketId: string) => Promise<SignedEvidence | undefined>;
  /** The key that signs evidence packages; undefined if they are not signed. */
  evidenceKey?: { algorithm: "ed25519"; keyId: string; publicKey: string };
  /** Signs the audit log's check with the evidence key; unsigned without. */
  auditSigner?: Pick<EvidenceSigner, "sign">;
  /** How far each target of `audit.forward` got. */
  auditForwarding?: () => Promise<AuditForwardStatus[]>;
  /** A file a run of the project recorded, if it is still kept. */
  readRecording?: (
    projectId: string,
    runId: string,
    file: { path: string; stored?: string },
  ) => Promise<Buffer | undefined>;
  /** Where recordings are kept, and how much; for Setup. */
  recordings?: () => Promise<RecordingsSummary>;
  /** The settings stored in nightmill; without it, they cannot be read or changed here. */
  settings?: SettingsStore | undefined;
  /** Adds projects from the web interface. */
  projectSetup?:
    | Pick<
        ProjectSetup,
        "repositories" | "create" | "overview" | "update" | "proposeFactory" | "ownFlow" | "remove"
      >
    | undefined;
  /** For tests: how the code from GitHub becomes an app. */
  convertManifest?: typeof convertManifest;
  /** The egress proxy's model credentials, sealed for it: the server only passes them on. */
  modelAccess?: ModelAccess | undefined;
  /** The runner's public key, which registry logins are sealed for. */
  registrySealingKey?: string | undefined;
  /** For tests: whether an OpenID Connect provider answers. */
  checkOidc?: (settings: OidcSettings) => Promise<void>;
  /** Secrets set in nightmill, and whether a file of a name wins over them. */
  secrets?:
    | {
        store: SecretStore;
        isFile: (name: string) => Promise<boolean>;
        /** A secret as plugins get it: the file, or else the stored one. */
        read?: (name: string) => Promise<Secret | undefined>;
        /** The secrets the configuration uses, for the list in the web interface. */
        needed?: () => NeededSecret[];
        /** Whether Vault gives plugin secrets, too: then a missing one may be there. */
        vault?: boolean;
      }
    | undefined;
  /** The built web interface; without it there is only the API. */
  pages?: Pages | undefined;
  /** The backups of the deployment; `undefined` where it makes none. */
  backups?: (() => Promise<BackupView[] | undefined>) | undefined;
  /** What it knows of newer releases. */
  updates?: Pick<UpdateCheck, "status"> | undefined;
  /** Where nightmill runs, if on Kubernetes. */
  kubernetes?: BackupsView["kubernetes"];
  /** Copies of the backups elsewhere, if set up. */
  copies?: Pick<BackupCopies, "status" | "run"> | undefined;
  /** The files of the secrets directory that a new host needs; see `secrets-export.ts`. */
  secretFiles?: (() => Promise<SecretFile[]>) | undefined;
  /** For tests: whether copies can be written where they are to go. */
  /** Throws unless copies can be written there; the storage is reached by default. */
  checkCopies?: (copies: StorageSettings, secrets: Record<string, Secret>) => Promise<void>;
  /** The address people open in their browser. */
  publicUrl: string;
  /** Reverse proxies in front whose `X-Forwarded-For` tells the client's address. */
  trustedProxies?: number;
  logger: Logger;
}

/** Where the provider sends the browser back to. */
export const OIDC_CALLBACK = "/api/v1/login/oidc/callback";
const CredentialName = z.strictObject({ name: z.string().regex(/^[a-z0-9]+(_[a-z0-9]+)+$/) });
const ProviderName = z.strictObject({
  name: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
});
/** A model provider for the egress proxy, which checks it in full; no secret is in it. */
const ProviderInput = z
  .object({ kind: z.string().max(40) })
  .catchall(z.union([z.string().max(500), z.boolean()]));
type PackageCredential = "none" | "bearer" | "basic" | { header: string };
/** A package registry for the egress proxy, its credential sealed for it; the proxy checks it in full. */
export const PackageRegistryChange = z.strictObject({
  url: z.string().max(2000),
  credential: z.union([
    z.enum(["none", "bearer", "basic"]),
    z.strictObject({ header: z.string().max(100) }),
  ]),
  sealed: z
    .strictObject({ v: z.literal(1), key: z.string(), nonce: z.string(), data: z.string() })
    .optional(),
});
/** Only the shape: what is inside, only the egress proxy can read. */
const SealedCredential = z.strictObject({
  sealed: z.strictObject({
    v: z.literal(1),
    key: z.string().max(200),
    nonce: z.string().max(100),
    data: z.string().max(64 * 1024),
  }),
});
type PoliciesKind = "principles" | "skills";
const KIND_NAMES: Record<PoliciesKind, string> = { principles: "principle", skills: "skill" };
// Not strict: under a project group the path has its name, too.
const PoliciesEntry = z.object({
  kind: z.enum(["principles", "skills"]),
  name: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
});
const PrincipleInput = z.strictObject({
  text: z.string().trim().min(1).max(100_000),
  required: z.boolean(),
});
const PoliciesMcp = z.strictObject({
  servers: z
    .array(
      z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
    )
    .max(100),
});
const PoliciesRegistries = z.strictObject({
  registries: z
    .array(
      z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
    )
    .max(50),
});
/** As under `models` in nightmill.yaml; the settings check each model's form. */
const ModelRulesInput = z.strictObject({
  aliases: z.record(z.string().max(64), z.string().max(200)).default({}),
  allowed: z.array(z.string().max(200)).max(100).default([]),
  /** Left out: they stay as they are. */
  fallbacks: z.record(z.string().max(200), z.array(z.string().max(200)).max(5)).optional(),
});
/** What may be spent; without `dayUsd` and `monthUsd`, there is no budget. */
const BudgetInput = z.strictObject({
  dayUsd: z.number().positive().max(10_000_000).nullable().optional(),
  monthUsd: z.number().positive().max(10_000_000).nullable().optional(),
  alerts: z.array(z.int().min(1).max(100)).max(5).optional(),
});
function budgetToStore(
  input: z.infer<typeof BudgetInput>,
): { dayUsd?: number; monthUsd?: number; alerts?: number[] } | undefined {
  if (input.dayUsd == null && input.monthUsd == null) return undefined;
  return {
    ...(input.dayUsd != null && { dayUsd: input.dayUsd }),
    ...(input.monthUsd != null && { monthUsd: input.monthUsd }),
    ...(input.alerts !== undefined && { alerts: [...new Set(input.alerts)].sort((a, b) => a - b) }),
  };
}
function describeBudget(budget: { dayUsd?: number; monthUsd?: number; alerts?: number[] }): string {
  return [
    budget.dayUsd !== undefined && `$${budget.dayUsd} a day`,
    budget.monthUsd !== undefined && `$${budget.monthUsd} a month`,
    `alerts at ${(budget.alerts ?? [80, 100]).map((percent) => `${percent}%`).join(", ") || "none"}`,
  ]
    .filter(Boolean)
    .join(", ");
}
/** A limit of runs at once and a priority; `null` or left out: as the level above. */
const RunRulesInput = z.strictObject({
  max: z.int().positive().max(1000).nullable().optional(),
  priority: z.enum(["high", "normal", "low"]).nullable().optional(),
});
function runsToStore(
  input: z.infer<typeof RunRulesInput>,
): { max?: number; priority?: "high" | "normal" | "low" } | undefined {
  const runs = {
    ...(input.max != null && { max: input.max }),
    ...(input.priority != null && { priority: input.priority }),
  };
  return Object.keys(runs).length === 0 ? undefined : runs;
}
/** Cost rules: a number, `null` for none at this level, left out for as the level above. */
const CostRulesInput = z.strictObject({
  ticketUsd: z.number().positive().max(100_000).nullable().optional(),
  unusual: z.number().min(1.5).max(100).nullable().optional(),
});
function costsToStore(
  input: z.infer<typeof CostRulesInput>,
): z.infer<typeof CostRulesInput> | undefined {
  const costs = {
    ...(input.ticketUsd !== undefined && { ticketUsd: input.ticketUsd }),
    ...(input.unusual !== undefined && { unusual: input.unusual }),
  };
  return Object.keys(costs).length === 0 ? undefined : costs;
}
function describeCosts(costs: z.infer<typeof CostRulesInput> | undefined): string {
  const ticket = costs?.ticketUsd;
  const unusual = costs?.unusual;
  return [
    ticket === undefined
      ? "ticket limit as the level above"
      : ticket === null
        ? "no ticket limit"
        : `$${ticket} a ticket`,
    unusual === undefined
      ? "unusual costs as the level above"
      : unusual === null
        ? "no alert for unusual costs"
        : `alert at ${unusual} times the usual`,
  ].join(", ");
}
/** Autonomy rules: a rate from 0 to 1, `null` for never at this level, left out for as the level above. */
const AutonomyRulesInput = z.strictObject({
  failureRate: z.number().gt(0).max(1).nullable().optional(),
  reworkRate: z.number().gt(0).max(1).nullable().optional(),
  window: z.int().min(4).max(200).nullable().optional(),
});
function autonomyToStore(input: z.infer<typeof AutonomyRulesInput>) {
  return {
    ...(input.failureRate !== undefined && { failureRate: input.failureRate }),
    ...(input.reworkRate !== undefined && { reworkRate: input.reworkRate }),
    ...(input.window != null && { window: input.window }),
  };
}
function describeAutonomy(rules: ReturnType<typeof autonomyToStore>): string {
  const rate = (value: number | null | undefined, what: string) =>
    value === undefined
      ? `${what} as the level above`
      : value === null
        ? `never for ${what}`
        : `${Math.round(value * 100)}% ${what}`;
  return [
    rate(rules.failureRate, "failed"),
    rate(rules.reworkRate, "sent back"),
    rules.window === undefined ? "window as the level above" : `of the last ${rules.window}`,
  ].join(", ");
}
function describeRuns(runs: { max?: number; priority?: string }): string {
  return [
    runs.max === undefined ? "no limit of runs at once" : `at most ${runs.max} at once`,
    `priority ${runs.priority ?? "as the level above"}`,
  ].join(", ");
}
/** The models as stored: the fallbacks stored before stay when the change leaves them out. */
function modelsToStore(
  models: z.infer<typeof ModelRulesInput>,
  stored: unknown,
): { aliases: Record<string, string>; allowed: string[]; fallbacks?: Record<string, string[]> } {
  const kept = objectOfSettings(stored).fallbacks as Record<string, string[]> | undefined;
  const fallbacks = models.fallbacks ?? kept;
  return {
    aliases: models.aliases,
    allowed: models.allowed,
    ...(fallbacks !== undefined && Object.keys(fallbacks).length > 0 && { fallbacks }),
  };
}
const ProjectParams = z.object({
  slug: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
});
const StopTarget = z.strictObject({
  scope: z.enum(["instance", "group", "project"]),
  /** The project group's or project's name; not for the instance. */
  name: z.string().max(64).optional(),
});
const StopInput = StopTarget.extend({ reason: z.string().trim().min(1).max(500) });
const PoliciesMinimum = z.strictObject({
  /** A stage chooses only its agent, whose model counts; left out: as it is. */
  fixedAgents: z.boolean().optional(),
  gate: z.enum(["auto", "review"]),
  autoApprove: z.enum(["none", "low", "medium"]),
  autoMerge: z.boolean(),
  /** Left out: as they are. */
  stages: BuiltinStages.optional(),
  /** Stages of the library every pipeline has, by name; left out: as they are. */
  library: z.array(z.string().max(104)).max(20).optional(),
  /** Checks every pipeline runs, by name; left out: as they are. */
  suites: z
    .record(
      z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
      z.strictObject({
        description: z.string().trim().min(1).max(500).optional(),
        command: z.string().trim().min(1).max(10_000),
        network: z.array(z.string().max(64)).max(20).default([]),
      }),
    )
    .optional(),
  /** The only network profiles projects may use; null: any; left out: as they are. */
  networks: z.array(z.string().max(64)).max(50).nullable().optional(),
});
const ExceptionInput = z.strictObject({
  project: z.string().min(1).max(100),
  rule: z
    .string()
    .regex(
      EXCEPTION_RULE,
      "use principle:<name>, skill:<name>, stage:<name>, check:<name>, network:<profile>, gate, autoApprove, autoMerge or flow",
    ),
  reason: z.string().trim().min(1).max(500),
  owner: z.string().trim().min(1).max(200),
  expires: z.iso.date(),
});
const ExceptionTarget = z.object({ project: z.string().min(1), rule: z.string().min(1) });

const GroupParams = z.object({
  group: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
});
const GroupInput = z.strictObject({
  description: z.string().trim().max(500).optional(),
  projects: z.array(z.string()).max(1000),
  /** `user:<e-mail address>` or `group:<group>`; left out: as they are. */
  maintainers: z.array(Maintainer).max(100).optional(),
});
const SkillInput = PrincipleInput.extend({ description: z.string().trim().min(1).max(1024) });
/** A stage of the library, as `factory.yaml` writes one; the settings check it in full. */
const LibraryStageInput = z.record(z.string(), z.unknown());
/** Which flows projects may take; the settings check it in full. */
const FlowPolicyInput = z.strictObject({
  mode: z.enum(["open", "choose", "enforced"]),
  offer: z.array(z.string().max(200)).max(50).optional(),
  flow: z.string().max(200).nullable().optional(),
  rules: z
    .array(
      z.strictObject({ labels: z.array(z.string().max(100)).max(20), flow: z.string().max(200) }),
    )
    .max(50)
    .optional(),
});
/** A flow's next version: its stages and edges as `factory.yaml` writes them. */
const LibraryFlowInput = z.strictObject({
  title: z.string().trim().min(1).max(200).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  stages: z.record(z.string(), z.unknown()),
  edges: z.array(z.unknown()).max(200).optional(),
});
/** A flow to check, as `factory.yaml` writes it. */
const FlowCheckInput = z.strictObject({
  stages: z
    .record(z.string(), z.unknown())
    .refine((stages) => Object.keys(stages).length <= 100, "a flow has 100 stages at most"),
  edges: z.array(z.unknown()).max(200).optional(),
});
const LibraryStageName = z.object({
  name: z
    .string()
    .max(63)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
});
const PackName = z.object({
  name: z
    .string()
    .max(40)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes"),
});
const StagePackInput = StagePack;
const CheckRegistriesInput = z.strictObject({ registries: z.array(CheckRegistry).max(50) });
const StageTestInput = z.strictObject({
  name: z
    .string()
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]*$/),
  stage: z.record(z.string(), z.unknown()),
});
const CopiesSetup = z.strictObject({
  /** One of them, as under `backups.copies` in nightmill.yaml. */
  s3: z.record(z.string(), z.unknown()).optional(),
  azure: z.record(z.string(), z.unknown()).optional(),
  webdav: z.record(z.string(), z.unknown()).optional(),
  keep: z.int().positive().max(1000).optional(),
  /** S3: both, or neither to keep the stored ones. */
  accessKeyId: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]{1,256}$/, "an access key ID has no spaces")
    .optional(),
  secretAccessKey: z.string().trim().min(1).max(4096).optional(),
  /** Azure: the container's shared access signature; left out to keep the stored one. */
  sasToken: z
    .string()
    .trim()
    .regex(/^\??[\x21-\x7e]{1,4096}$/, "a SAS token has no spaces")
    .optional(),
  /** WebDAV: left out to keep the stored one. */
  password: z.string().min(1).max(4096).optional(),
});
/** What each kind's secrets are called in the request. */
const COPY_FIELDS = {
  s3: { access_key_id: "accessKeyId", secret_access_key: "secretAccessKey" },
  azure: { sas_token: "sasToken" },
  webdav: { password: "password" },
} as const satisfies Record<CopyKind, Record<string, keyof z.infer<typeof CopiesSetup>>>;
const COPY_MISSING = {
  s3: "enter the access key ID and the secret access key",
  azure: "enter the SAS token",
  webdav: "enter the password",
} as const satisfies Record<CopyKind, string>;

const RecordingsSetup = CopiesSetup.omit({ keep: true }).extend({
  keepDays: z.int().min(0).max(3650),
});

/** Days a command line stays signed in. */
const CLI_TOKEN_DAYS = 90;
/** An assistant's token lasts as long as the command line's; then it signs in again. */
const MCP_TOKEN_DAYS = 90;
const CliLoginStart = z.strictObject({
  /** The computer, such as `ada-laptop`; it names the token. */
  name: z
    .string()
    .trim()
    .toLowerCase()
    .transform((text) =>
      text
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[^a-z0-9]+/, "")
        .slice(0, 50),
    )
    .pipe(z.string().min(1, "a name for the computer"))
    .transform((text) => `cli-${text}`),
});
const CliLoginId = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{22}$/) });
const CliLoginPoll = z.strictObject({ secret: z.string().min(1).max(100) });
const CliLoginCode = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/) });
const CliLoginDecision = z.strictObject({ approve: z.boolean() });
/** RFC 7591: what an app says about itself; other fields are ignored. */
const OAuthRegistration = z.object({
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
});
const OAuthAuthorize = z.object({
  client_id: z.string().max(100),
  redirect_uri: z.string().max(2000),
  response_type: z.string().max(50),
  code_challenge: z.string().max(200),
  code_challenge_method: z.string().max(20).default("plain"),
  state: z.string().max(1000).optional(),
});
const OAuthToken = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().max(200),
  redirect_uri: z.string().max(2000),
  client_id: z.string().max(100),
  code_verifier: z.string().max(200),
});
const OAuthRequestId = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

const LoginSetup = z.strictObject({
  /** As under `login.oidc` in nightmill.yaml. */
  oidc: z.record(z.string(), z.unknown()),
  clientSecret: z.string().trim().min(1).max(4096).optional(),
});
const OidcTransaction = z
  .string()
  .max(1000)
  .transform((text, context) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.strictObject({ state: z.string(), nonce: z.string(), verifier: z.string() }));

class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const Id = z.object({ id: z.uuid() });
const FollowUpParams = z.object({ id: z.uuid(), followUp: z.uuid() });
const FollowUpQuery = z.strictObject({ project: z.string().max(100).optional() });
/** Follow-ups, with the ticket whose agent proposed them and the one they became. */
const FOLLOW_UPS = `select f.id, f.title, f.body, f.status, f.created_at as "createdAt",
    f.decided_at as "decidedAt", u.display_name as "decidedBy", p.slug as project,
    t.id as "ticketId", t.external_id as ticket, t.title as "ticketTitle",
    s.id as "startedTicketId", s.external_id as "startedTicket"
  from follow_ups f
  join tickets t on t.id = f.ticket_id
  join projects p on p.id = t.project_id
  left join users u on u.id = f.decided_by
  left join tickets s on s.id = f.started_ticket_id`;
const RecordingParams = z.object({ id: z.uuid(), run: z.uuid(), "*": z.string().min(1).max(1000) });
/** Spaces around a password come from copying it, and are never part of one. */
const Password = z.string().trim().min(1).max(200);
const Login = z.strictObject({ email: z.string().trim().min(1).max(320), password: Password });
const PasswordChange = z.strictObject({ current: Password, password: Password });
/** The account's password again, and the passphrase the file is encrypted with. */
const SecretsDownload = z.strictObject({
  password: Password,
  passphrase: z.string().max(MAX_PASSPHRASE),
});
const EmailParam = z.object({ email: z.string().trim().min(1).max(320) });
const NewUser = z.strictObject({
  email: z.string().trim().min(1).max(320),
  name: z.string().trim().min(1).max(100).optional(),
  role: z.string().regex(ROLE_NAME),
});
const RoleChange = z.strictObject({ role: z.string().regex(ROLE_NAME) });
const RolesChange = z.strictObject({
  /** The company roles as a whole, in place of those there are. */
  roles: z.record(z.string().regex(ROLE_NAME), RoleDefinitionInput),
});
const TokenInput = z.strictObject({
  name: z.string().regex(TOKEN_NAME),
  /** `audit`: reads the audit log and nothing else. */
  role: z.enum([...ROLES, "audit"]),
  days: z.number().int().min(1).max(MAX_TOKEN_DAYS),
});
const TokenParams = z.object({ name: z.string().regex(TOKEN_NAME) });

/** All that a token with the role `audit` reaches: reading the audit log and checking its chain. */
export const AUDIT_TOKEN_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/v1/audit/export",
  "GET /api/v1/audit/verify",
]);

/**
 * What an API token may reach, besides what its role allows: reading tickets,
 * runs, projects, costs and quality, and acting on tickets and tasks. Never
 * accounts, tokens, secrets, settings, the policies, setup or the audit log (see
 * `AUDIT_TOKEN_ROUTES` for a token of its own).
 */
export const TOKEN_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/v1/session",
  "GET /api/v1/openapi.json",
  "GET /api/v1/metrics",
  "POST /api/v1/projects/:slug/alerts",
  "GET /api/v1/projects",
  "GET /api/v1/costs",
  "GET /api/v1/costs/export",
  "GET /api/v1/tasks",
  "POST /api/v1/projects/:slug/tasks/:name/start",
  "GET /api/v1/quality",
  "GET /api/v1/delivery",
  "POST /api/v1/projects/:slug/evals",
  "GET /api/v1/tickets",
  "GET /api/v1/tickets/:id",
  "GET /api/v1/tickets/:id/changes",
  "GET /api/v1/tickets/:id/evidence",
  "GET /api/v1/evidence/key",
  "GET /api/v1/stops",
  "GET /api/v1/compliance",
  "PUT /api/v1/stops",
  "DELETE /api/v1/stops",
  "GET /api/v1/runs/:id/log",
  "POST /api/v1/tickets/:id/decision",
  "POST /api/v1/tickets/:id/answers",
  "POST /api/v1/tickets/:id/retry",
  "POST /api/v1/tickets/:id/cancel",
  "POST /api/v1/tickets/:id/take",
  "POST /api/v1/tickets/:id/give-back",
  "POST /api/v1/tickets/:id/failure",
  "DELETE /api/v1/tickets/:id/failure",
  "POST /api/v1/projects/:slug/autonomy/restore",
  "GET /api/v1/projects/:slug/readiness",
  "POST /api/v1/projects/:slug/readiness/tickets",
  "GET /api/v1/follow-ups",
  "GET /api/v1/tickets/:id/follow-ups",
  "POST /api/v1/tickets/:id/follow-ups/:followUp/start",
  "POST /api/v1/tickets/:id/follow-ups/:followUp/dismiss",
  "DELETE /api/v1/session/token",
  "POST /api/v1/mcp",
]);
const FirstAdmin = z.strictObject({
  code: z.string().max(100),
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().min(1).max(320),
  password: Password,
});
const GiveBack = z.strictObject({ message: z.string().max(20_000).default("") });
const FailureReport = z.strictObject({ reason: z.string().trim().min(1).max(2000) });
const ReadinessTickets = z.strictObject({
  /** Only these findings; left out: all that are missing. */
  keys: z
    .array(z.string().regex(/^[a-z-]{1,40}$/))
    .max(20)
    .optional(),
});
const TicketQuery = z.strictObject({
  project: z.string().optional(),
  /** Comma-separated, or `all`. */
  status: z
    .string()
    .default("open,running,waiting")
    .transform((value) => (value === "all" ? [...TICKET_STATUSES] : value.split(",")))
    .pipe(z.array(z.enum(TICKET_STATUSES))),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** `next` of the page before. */
  after: z
    .string()
    .max(200)
    .transform((text, context) => {
      const cursor = decodeTicketCursor(text);
      if (cursor === undefined) {
        context.addIssue({ code: "custom", message: "is no `next` this API gave" });
        return z.NEVER;
      }
      return cursor;
    })
    .optional(),
});
const CostQuery = z.strictObject({ period: z.enum([...BUDGET_PERIODS, "all"]).default("month") });
const Day = z.iso.date();
/** Both days included, in UTC; by default the current month. At most a little over a year. */
const CostExportQuery = z
  .strictObject({ from: Day.optional(), to: Day.optional() })
  .transform(({ from, to }) => {
    const today = new Date().toISOString().slice(0, 10);
    return { from: from ?? `${today.slice(0, 8)}01`, to: to ?? today };
  })
  .refine(({ from, to }) => from <= to, "`from` is after `to`")
  .refine(
    ({ from, to }) => Date.parse(to) - Date.parse(from) <= 400 * 86_400_000,
    "at most 400 days at once",
  );
const DeliveryQuery = z.strictObject({ weeks: z.coerce.number().int().min(1).max(52).default(12) });
const Slug = z.object({ slug: z.string() });
const SecretName = z.object({ name: z.string().max(100) });
/** As names in nightmill.yaml: lower case, digits and single dashes. */
const AgentName = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
    .max(50),
});
const ImageRegistryParams = z.object({ registry: ImageRegistryName });
/** A login to a private image registry, its password or token sealed for the runner. */
export const ImageRegistryChange = z.strictObject({
  username: z
    .string()
    .trim()
    .regex(/^[^\s:]{1,256}$/, "use a user name without spaces or `:`"),
  password: z.strictObject({
    v: z.literal(1),
    key: z.string(),
    nonce: z.string(),
    data: z.string(),
  }),
});
const GitHubAppStart = z.strictObject({
  /** Empty: the app belongs to the account of who creates it. */
  organization: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "not a GitHub organization name")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** For GitHub Enterprise Server, its host. */
  host: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "not a host name")
    .default("github.com"),
  /** The page to come back to: Setup, or the guided setup. */
  returnTo: z.enum(["/setup", "/welcome"]).default("/setup"),
});
const GitHubAppReturn = z.object({ code: z.string().max(100), state: z.string().max(100) });
/** A private key is a few kilobytes. */
const SecretValue = z.strictObject({
  value: z
    .string()
    .min(1)
    .max(32 * 1024),
});
const AuditQuery = z.strictObject({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const AuditExportQuery = z.strictObject({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});
const SettingsChange = z.strictObject({
  /** The version the change was made from. */
  base: z.int().nonnegative(),
  settings: z.record(z.string(), z.unknown()),
  comment: z.string().trim().max(500).default(""),
});
const PriceModel = z
  .string()
  .trim()
  .max(200)
  .regex(/^[^/\s]+\/\S+$/, "use `<provider>/<model>`, `<provider>/*` or `*/*`");
const PriceValue = z.number().nonnegative().max(100_000);
const PriceChange = z.strictObject({
  model: PriceModel,
  /** None: take it away, so that the list price or the default counts again. */
  price: z
    .strictObject({
      input: PriceValue,
      output: PriceValue,
      cacheRead: PriceValue.optional(),
      cacheWrite: PriceValue.optional(),
      cacheWriteLong: PriceValue.optional(),
    })
    .nullable(),
});
const EvalBody = z.strictObject({
  stage: z.string().min(1),
  model: z.string().trim().min(1).max(200).optional(),
  promptRef: z.string().trim().min(1).max(250).optional(),
  runs: z.union([
    z.strictObject({ id: z.uuid() }),
    z.strictObject({ last: z.int().min(1).max(MAX_REPLAYS) }),
  ]),
  judge: z.boolean().default(true),
});
const TaskParams = z.object({ slug: z.string(), name: z.string() });
const ChangesQuery = z.strictObject({
  since: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
});
const LogQuery = z.strictObject({ after: z.coerce.number().int().min(0).default(0) });
/** Names the run it is about: what is decided must be what the human has seen. */
const Answers = z.strictObject({
  stage: z.string().min(1),
  attempt: z.int().min(0),
  /** One per question, in their order; empty leaves it to the agent. */
  answers: z.array(z.string().trim().max(4000)).min(1).max(3),
});

const Decision = z
  .strictObject({
    stage: z.string().min(1),
    attempt: z.int().min(0),
    decision: z.enum(["approved", "rejected"]),
    comment: z.string().trim().max(20_000).default(""),
    /** On files and lines, for the agent. */
    comments: z
      .array(
        z.strictObject({
          path: z.string().min(1).max(1000),
          line: z.int().positive().optional(),
          body: z.string().trim().min(1).max(4000),
        }),
      )
      .max(50)
      .default([]),
  })
  .refine(
    ({ decision, comment, comments }) =>
      decision === "approved" || comment !== "" || comments.length > 0,
    { path: ["comment"], message: "say what should change" },
  )
  .refine(({ decision, comments }) => decision === "rejected" || comments.length === 0, {
    path: ["comments"],
    message: "nobody works on them after an approval",
  });

/**
 * GitHub's deliveries may be up to 25 MB, but those that matter here are far
 * smaller, and a lost one is polled for: no one makes the server hold more.
 */
const MAX_WEBHOOK = 1024 * 1024;
const WebhookParams = z.object({ scm: z.string().regex(/^[a-z][a-z0-9-]*$/) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) =>
    issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`,
  );
  throw new ApiError(400, problems.join("; "));
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A stored mapping, copied, or an empty one. */
function objectOfSettings(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function parseUrl(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

/**
 * The API of the web interface, under `/api/v1`. It is closed by default:
 * a route needs a login unless it is marked `public`.
 */
export async function createApi(options: ApiOptions): Promise<FastifyInstance> {
  const { pool, store, accounts, logs, agent, logger } = options;
  const tokens = new ApiTokens(pool, accounts);
  const cliLogins = new CliLogins(pool);
  const oauth = new OAuthStore(pool);
  const http = new HttpMetrics();

  /**
   * What the account may do in a project: its own roles, and those the
   * project's `roles` give it there. Tokens have only their own.
   */
  const permissionsIn = (account: Account, slug: string): Permissions => {
    const rules = options.projectRoles?.()[slug];
    // A personal token acts as the person; the organization's have only their own.
    if (rules === undefined || (account.token !== undefined && !account.token.personal)) {
      return account.permissions;
    }
    const given = rolesFor(rules, { email: account.email, groups: account.groups ?? [] });
    return together(account.permissions, accounts.roles.permissionsOf(given));
  };
  /**
   * The projects the account may see, by slug: all of them (null) for
   * administrators and the organization's API tokens, otherwise those whose
   * `roles` name it, by e-mail address, group or `everyone`.
   */
  const visibleOf = (account: Account): string[] | null => {
    if (includesRole(account.role, "admin")) return null;
    if (account.token !== undefined && !account.token.personal) return null;
    const who = { email: account.email, groups: account.groups ?? [] };
    return Object.entries(options.projectRoles?.() ?? {})
      .filter(([, rules]) => rolesFor(rules, who).length > 0)
      .map(([slug]) => slug);
  };
  const sees = (account: Account, slug: string) => {
    const visible = visibleOf(account);
    return visible === null || visible.includes(slug);
  };
  /** The account's role in a project: never less than its own. */
  const roleIn = (account: Account, slug: string): Role =>
    permissionsIn(account, slug).access ?? account.role;
  /** The slug of the project a route is about, if it is one the account can see. */
  const projectOfRoute = async (request: FastifyRequest): Promise<string | undefined> => {
    const params = (request.params ?? {}) as { slug?: unknown; id?: unknown };
    if (typeof params.slug === "string") return params.slug;
    const id = Id.safeParse({ id: params.id });
    if (!id.success || request.account === null) return undefined;
    const { rows } = await pool.query<{ slug: string }>(
      `select p.slug from tickets t join projects p on p.id = t.project_id
       where t.id = $1 and t.org_id = any($2)`,
      [id.data.id, request.account.orgIds],
    );
    return rows[0]?.slug;
  };
  const publicUrl = new URL(options.publicUrl);
  const secure = publicUrl.protocol === "https:";
  // Browsers accept `__Host-` cookies only over HTTPS and from this very host.
  const cookieName = secure ? "__Host-nightmill" : "nightmill";
  const cookieOptions = { path: "/", httpOnly: true, sameSite: "strict", secure } as const;

  const app = fastify({
    logger: false,
    bodyLimit: 64 * 1024,
    // The nearest so many hops, as a number does for proxy-addr.
    trustProxy: (_address: string, hop: number) => hop < (options.trustedProxies ?? 0),
  });
  const routes = collectRoutes(app);
  await app.register(cookie);
  app.removeContentTypeParser("text/plain"); // JSON only
  app.decorateRequest("account", null);
  app.decorateRequest("trace", null);
  const { tracer } = options;
  if (tracer !== undefined) {
    app.addHook("onRequest", async (request) => {
      const parent = parseTraceparent(request.headers.traceparent as string | undefined);
      request.trace = {
        start: now(),
        traceId: parent?.traceId ?? newTraceId(),
        ...(parent && { parentSpanId: parent.parentSpanId }),
      };
    });
    app.addHook("onResponse", async (request, reply) => {
      const route = request.routeOptions.url;
      if (request.trace === null || route === undefined || !route.startsWith("/api/")) return;
      tracer.record({
        ...request.trace,
        spanId: newSpanId(),
        name: `${request.method} ${route}`,
        kind: SPAN_KIND.server,
        end: now(),
        attributes: {
          "http.request.method": request.method,
          "http.route": route,
          "http.response.status_code": reply.statusCode,
        },
        ...(reply.statusCode >= 500 ? { error: `answered ${reply.statusCode}` } : {}),
      });
    });
  }
  app.addHook("onRoute", ({ method, url, config }) => {
    const changes = [method].flat().some((each) => each !== "GET" && each !== "HEAD");
    if (changes && !config?.public && config?.role === undefined) {
      throw new Error(`${method} ${url} does not say which role may use it`);
    }
  });

  /**
   * Keeps other websites in the user's browser out, also those that point
   * their own name at this server (DNS rebinding): the request must be meant
   * for nightmill's address, and changes must come from its own pages.
   */
  const checkOrigin = (request: FastifyRequest) => {
    const host = parseUrl(`http://${request.headers.host}`);
    const local = host !== undefined && LOOPBACK.has(host.hostname);
    if (!local && request.headers.host !== publicUrl.host) {
      throw new ApiError(421, "wrong address: set `http.publicUrl` to the one you use");
    }
    const { origin } = request.headers;
    if (origin === undefined || request.method === "GET" || request.method === "HEAD") return;
    if (origin === publicUrl.origin) return;
    if (local && origin === `http://${request.headers.host}`) return;
    throw new ApiError(403, "requests from other websites are not allowed");
  };

  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    checkOrigin(request);
    if (request.routeOptions.config.public) return;
    // Only nightmill's own tokens: a proxy in front may send its own `Authorization`.
    const bearer = /^Bearer\s+(nmt_\S*)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (bearer !== undefined) {
      // An API token, and nothing else: no cookie is looked at then.
      request.account = (await tokens.authenticate(bearer)) ?? null;
      if (request.account === null) throw new ApiError(401, "the API token is not valid");
      const route = `${request.method} ${request.routeOptions.url}`;
      if (request.account?.token?.audit) {
        // An audit token reads the audit log, as an administrator would, and nothing else.
        if (AUDIT_TOKEN_ROUTES.has(route)) return;
        throw new ApiError(403, "an audit token only reads the audit log");
      }
      if (!TOKEN_ROUTES.has(route)) {
        throw new ApiError(403, "API tokens cannot do this; sign in to the web interface");
      }
    } else {
      const token = request.cookies[cookieName];
      request.account = token ? ((await accounts.authenticate(token)) ?? null) : null;
    }
    if (request.account === null) throw new ApiError(401, "sign in first");
    const { role, inProject } = request.routeOptions.config;
    const project = inProject ? await projectOfRoute(request) : undefined;
    // A project one may not see is one that is not there.
    if (project !== undefined && !sees(request.account, project)) {
      const about = (request.params as { id?: unknown } | undefined)?.id;
      throw new ApiError(404, about === undefined ? "no such project" : "no such ticket");
    }
    if (role === undefined || includesRole(request.account.role, role)) return;
    const here = project === undefined ? request.account.role : roleIn(request.account, project);
    if (!includesRole(here, role)) {
      throw new ApiError(403, `this takes the role ${role}; yours is ${here}`);
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode ?? 500;
    // An MCP client learns from here where to get a token (RFC 9728).
    if (status === 401 && request.routeOptions.url === "/api/v1/mcp") {
      reply.header(
        "www-authenticate",
        `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/api/v1/mcp", publicUrl).href}"`,
      );
    }
    if (status >= 400 && status < 500) return reply.code(status).send({ error: error.message });
    // What another service answered, as worded here: not a problem of nightmill's own.
    if (error instanceof ApiError && status === 502) {
      return reply.code(502).send({ error: error.message });
    }
    logger.error("request failed", {
      method: request.method,
      route: request.routeOptions.url,
      reason: error.message,
    });
    return reply.code(500).send({ error: "internal error" });
  });
  app.setNotFoundHandler(() => {
    throw new ApiError(404, "not found");
  });

  const accountOf = (request: FastifyRequest): Account => {
    if (request.account === null) throw new ApiError(401, "sign in first");
    return request.account;
  };
  /** For the audit log. */
  const actorOf = (request: FastifyRequest): Actor => {
    const { id, email, name, token } = accountOf(request);
    return token === undefined ? { id, name: email } : { name: `API token ${name}` };
  };
  const session = (account: Account): SessionView => {
    const { id, email, name, role, roles, permissions, hasPassword } = account;
    const projectRoles: Record<string, Role> = {};
    for (const slug of Object.keys(options.projectRoles?.() ?? {})) {
      const here = roleIn(account, slug);
      if (here !== role) projectRoles[slug] = here;
    }
    return {
      user: { id, email, name },
      role,
      roles,
      gates: GATE_KINDS.filter((kind) => permissions.gates.has(kind)),
      answers: permissions.answers,
      projectRoles,
      hasPassword,
      version: process.env.NIGHTMILL_VERSION ?? "dev",
    };
  };

  app.get("/api/v1/health", { config: { public: true } }, async () => ({ status: "ok" }));
  // What the routes are, as they are registered: only this instance's.
  let reference: Record<string, unknown> | undefined;
  app.get("/api/v1/openapi.json", async () => {
    reference ??= openApiOf({
      routes,
      docs: ROUTE_DOCS,
      tokenRoutes: TOKEN_ROUTES,
      version: process.env.NIGHTMILL_VERSION ?? "dev",
      server: publicUrl.origin,
      cookie: cookieName,
    });
    return reference;
  });

  if (options.scim !== undefined) await registerScim(app, { ...options.scim, publicUrl, logger });

  // Counted by route, not by address: ids would make a series each.
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === undefined || !route.startsWith("/api/")) return;
    http.observe(request.method, route, reply.statusCode, reply.elapsedTime / 1000);
  });
  /** For Prometheus, with an API token as its bearer credential. */
  app.get("/api/v1/metrics", async (request, reply) => {
    // They count every project: for those who see them all.
    if (visibleOf(accountOf(request)) !== null) {
      throw new ApiError(
        403,
        "the metrics take an administrator or an API token of the organization",
      );
    }
    return reply.type("text/plain; version=0.0.4; charset=utf-8").send(
      await readMetrics(pool, accountOf(request).orgIds, {
        http,
        version: process.env.NIGHTMILL_VERSION ?? "dev",
        ...(options.auditForwarding && { auditForwarding: await options.auditForwarding() }),
        ...(options.push?.publicKey !== undefined && { push: options.push.counts }),
      }),
    );
  });

  /** Starts the project's alert tasks, a ticket for each problem that has none open. */
  const startAlerts = async (slug: string, orgIds: string[] | undefined, alerts: Alert[]) => {
    const { rows } = await pool.query<{ id: string; orgId: string }>(
      `select id, org_id as "orgId" from projects
       where slug = $1 and ($2::uuid[] is null or org_id = any($2)) order by created_at limit 1`,
      [slug, orgIds ?? null],
    );
    const project = rows[0];
    if (project === undefined) throw new ApiError(404, "no such project");
    const tasks = (await options.tasks()).filter(
      ({ projectId, task }) => projectId === project.id && task.on.type === "alert",
    );
    if (tasks.length === 0) {
      throw new ApiError(409, "no task of this project starts on alerts: `on: { alert: true }`");
    }
    const results: { task: string; ticket: string | null; started: boolean; reason?: string }[] =
      [];
    for (const alert of alerts.slice(0, MAX_ALERTS)) {
      for (const { task } of tasks) {
        const result = await store.startTask(
          { orgId: project.orgId, projectId: project.id, task, cause: alertCause(alert) },
          { type: "system", id: "alerts" },
        );
        results.push({
          task: task.name,
          ticket: result.externalId ?? null,
          started: result.started,
          ...(result.started ? {} : { reason: result.reason }),
        });
      }
    }
    if (results.some(({ started }) => started)) {
      logger.info("alerts started tasks", { projectId: project.id, alerts: alerts.length });
    }
    return { tickets: results };
  };

  app.post(
    "/api/v1/projects/:slug/alerts",
    { config: { role: "reviewer", inProject: true }, bodyLimit: MAX_WEBHOOK },
    async (request, reply) => {
      const { slug } = parse(Slug, request.params);
      const alerts = readAlerts(request.body);
      if (alerts.length === 0) return reply.code(202).send({ tickets: [] });
      return reply.code(202).send(await startAlerts(slug, accountOf(request).orgIds, alerts));
    },
  );

  // Sentry cannot send a token, but signs each delivery: over these bytes.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
      done(null, body),
    );
    scope.post(
      "/api/v1/hooks/sentry/:slug",
      { config: { public: true }, bodyLimit: MAX_WEBHOOK },
      async (request, reply) => {
        const { slug } = parse(Slug, request.params);
        const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const secret = await options.sentrySecret?.().catch(() => undefined);
        const signature = request.headers["sentry-hook-signature"];
        if (
          secret === undefined ||
          !sentrySigned(
            body,
            typeof signature === "string" ? signature : undefined,
            secret.reveal(),
          )
        ) {
          logger.warn("a Sentry delivery was refused", { slug });
          throw new ApiError(401, "the delivery is not signed with the Sentry client secret");
        }
        // Installations and other resources are no problems in production.
        const resource = request.headers["sentry-hook-resource"];
        if (
          resource !== undefined &&
          !["event_alert", "issue", "error"].includes(String(resource))
        ) {
          return reply.code(202).send({ tickets: [] });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          throw new ApiError(400, "the body is not JSON");
        }
        const alerts = readAlerts(parsed);
        if (alerts.length === 0) return reply.code(202).send({ tickets: [] });
        return reply.code(202).send(await startAlerts(slug, undefined, alerts));
      },
    );
  });

  // Another system answers an `external` stage: signed with the stage's secret, over these bytes.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
      done(null, body),
    );
    scope.post(
      "/api/v1/hooks/stages/:run",
      { config: { public: true }, bodyLimit: 64 * 1024 },
      async (request, reply) => {
        const { run } = parse(z.object({ run: z.string().max(100) }), request.params);
        const header = (name: string) => {
          const value = request.headers[name];
          return typeof value === "string" ? value : undefined;
        };
        const timestamp = header(TIMESTAMP_HEADER);
        const signature = header(SIGNATURE_HEADER);
        const answered = await options.stageAnswer?.(run, {
          ...(timestamp !== undefined && { timestamp }),
          ...(signature !== undefined && { signature }),
          body: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
        });
        if (answered === undefined) throw new ApiError(404, "nightmill takes no answers here");
        if (!answered.ok) {
          logger.warn("an answer to an external stage was refused", { run, why: answered.reason });
          throw new ApiError(answered.status, answered.reason);
        }
        return reply.code(202).send({ accepted: true });
      },
    );
  });

  const webhook = options.webhook;
  if (webhook !== undefined) {
    // The body as it came, whatever its type: its signature is over these bytes.
    await app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
        done(null, body),
      );
      scope.post(
        "/api/v1/hooks/:scm",
        { config: { public: true }, bodyLimit: MAX_WEBHOOK },
        async (request, reply) => {
          const { scm } = parse(WebhookParams, request.params);
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(request.headers)) {
            if (value !== undefined)
              headers[name] = Array.isArray(value) ? value.join(", ") : value;
          }
          const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
          try {
            if (!(await webhook(scm, { headers, body }))) {
              throw new ApiError(404, `no SCM host ${scm} takes webhooks here`);
            }
          } catch (error) {
            if (!(error instanceof WebhookRefused)) throw error;
            logger.warn("a webhook delivery was refused", { scm, reason: error.message });
            throw new ApiError(401, error.message);
          }
          return reply.code(202).send({ accepted: true });
        },
      );
    });
  }

  app.post("/api/v1/session", { config: { public: true } }, async (request, reply) => {
    const { email, password } = parse(Login, request.body);
    let token: string | undefined;
    try {
      token = await accounts.login(email, password);
    } catch (error) {
      if (error instanceof BusyError) throw new ApiError(429, error.message);
      throw error;
    }
    const account = token === undefined ? undefined : await accounts.authenticate(token);
    if (token === undefined || account === undefined) {
      // Without the address: people type passwords into the wrong field.
      logger.warn("login failed");
      throw new ApiError(401, "wrong e-mail address or password");
    }
    logger.info("login", { userId: account.id });
    reply.setCookie(cookieName, token, { ...cookieOptions, maxAge: 30 * 24 * 3600 });
    return session(account);
  });

  // Until there is an administrator, whoever has the code from the log can become the first.
  const setup = new SetupCode();
  if (await accounts.needsAdmin()) setup.start(options.publicUrl, logger);
  const needsSetup = async () => {
    if (!setup.active) return false;
    // One may have been made on the command line meanwhile.
    if (await accounts.needsAdmin()) return true;
    setup.end();
    return false;
  };
  app.post("/api/v1/setup", { config: { public: true } }, async (request, reply) => {
    const body = parse(FirstAdmin, request.body);
    if (!(await needsSetup())) {
      throw new ApiError(409, "nightmill has an administrator already; sign in");
    }
    let token: string;
    try {
      setup.check(body.code);
      token = await accounts.addFirstAdmin(body);
    } catch (error) {
      if (error instanceof SetupCodeError) {
        if (error.code === "busy") throw new ApiError(429, error.message);
        logger.warn("wrong setup code");
        throw new ApiError(403, error.message);
      }
      if (error instanceof AccountError) throw new ApiError(400, error.message);
      throw error;
    }
    setup.end();
    const account = await accounts.authenticate(token);
    if (account === undefined) throw new Error("the first administrator has no session");
    logger.info("first administrator set up", { userId: account.id });
    reply.setCookie(cookieName, token, { ...cookieOptions, maxAge: 30 * 24 * 3600 });
    return session(account);
  });

  const { oidc } = options;
  app.get(
    "/api/v1/login",
    { config: { public: true } },
    async (): Promise<LoginView> => ({
      oidc: oidc ? { name: oidc.name } : null,
      setup: await needsSetup(),
    }),
  );
  if (oidc !== undefined) {
    // The browser comes back from another website, so this one cannot be `strict`.
    const transactionName = `${cookieName}-oidc`;
    const transactionOptions = { ...cookieOptions, sameSite: "lax" } as const;
    const fail = (reply: FastifyReply, error: unknown) => {
      if (!(error instanceof LoginError)) throw error;
      logger.warn("login at the provider failed", { reason: error.message });
      return reply.redirect(`/?login=${error.problem satisfies LoginProblem}`, 303);
    };
    app.get("/api/v1/login/oidc", { config: { public: true } }, async (request, reply) => {
      // The provider sends the browser back to nightmill's own address; the cookie must be there.
      if (request.headers.host !== publicUrl.host) {
        return reply.redirect(`${publicUrl.origin}/api/v1/login/oidc`, 303);
      }
      try {
        const { url, transaction } = await oidc.begin();
        reply.setCookie(transactionName, JSON.stringify(transaction), {
          ...transactionOptions,
          maxAge: 600,
        });
        return reply.redirect(url.href, 303);
      } catch (error) {
        return fail(reply, error);
      }
    });
    app.get(OIDC_CALLBACK, { config: { public: true } }, async (request, reply) => {
      const kept = OidcTransaction.safeParse(request.cookies[transactionName]);
      reply.clearCookie(transactionName, transactionOptions);
      try {
        if (!kept.success) throw new LoginError("failed", "it was not started in this browser");
        const { search } = new URL(request.url, publicUrl);
        const result = await accounts.loginWith(await oidc.finish(search, kept.data));
        if ("problem" in result) throw new LoginError(result.problem, `refused: ${result.problem}`);
        const account = await accounts.authenticate(result.token);
        logger.info("login", { userId: account?.id, oidc: true });
        reply.setCookie(cookieName, result.token, { ...cookieOptions, maxAge: 24 * 3600 });
        return reply.redirect("/", 303);
      } catch (error) {
        return fail(reply, error);
      }
    });
  }

  // Emergency stop: no run starts where one covers, and those that ran are stopped.
  const emergency = options.emergency;
  if (emergency !== undefined) {
    const target = (scope: StopScope, name: string | undefined): string => {
      if (scope === "instance") return "";
      if (name === undefined || !emergency.known(scope, name)) {
        throw new ApiError(
          404,
          `there is no ${scope === "group" ? "project group" : "project"} ${name ?? ""}`.trim(),
        );
      }
      return name;
    };
    app.get("/api/v1/stops", async (request) => {
      const account = accountOf(request);
      return {
        stops: (await emergency.stops.list())
          // A project's stop only to those who see the project.
          .filter((stop) => stop.scope !== "project" || sees(account, stop.name ?? ""))
          .map((stop) => ({ ...stop, at: stop.at.toISOString() })),
      };
    });
    app.put("/api/v1/stops", { config: { role: "admin" } }, async (request) => {
      const { scope, name, reason } = parse(StopInput, request.body);
      const at = target(scope, name);
      await emergency.stops.stop(scope, at, reason, actorOf(request));
      const stopped = await emergency.stopRuns(scope, at);
      logger.warn("runs stopped", { scope, name: at, reason, stopped });
      return { stopped };
    });
    app.delete("/api/v1/stops", { config: { role: "admin" } }, async (request) => {
      const { scope, name } = parse(StopTarget, request.query);
      const at = target(scope, name);
      if (!(await emergency.stops.resume(scope, at, actorOf(request)))) {
        throw new ApiError(404, "nothing is stopped there");
      }
      logger.info("runs resumed", { scope, name: at });
      return { resumed: true };
    });
  }

  const notifications = options.notifications;
  if (notifications !== undefined) {
    app.get("/api/v1/notifications", { config: { role: "admin" } }, async () => ({
      channels: notifications.channels(),
    }));
    app.post("/api/v1/notifications/:name/test", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(z.object({ name: z.string().max(64) }), request.params);
      if (!notifications.channels().some((channel) => channel.name === name)) {
        throw new ApiError(404, `there is no channel ${name}`);
      }
      try {
        await notifications.test(name);
      } catch (error) {
        throw new ApiError(502, `the message did not get there: ${(error as Error).message}`);
      }
      return { sent: true };
    });
  }

  const compliance = options.compliance;
  if (compliance !== undefined) {
    app.get("/api/v1/compliance", async (request): Promise<{ projects: ComplianceView[] }> => {
      const { orgIds } = accountOf(request);
      const visible = visibleOf(accountOf(request));
      const all = await compliance();
      return {
        projects: all
          .filter(({ orgId }) => orgIds.includes(orgId))
          .filter(({ slug }) => visible === null || visible.includes(slug))
          .map(({ orgId: _, slug, ...rest }) => ({ project: slug, ...rest })),
      };
    });
  }

  app.get("/api/v1/audit", { config: { role: "admin" } }, async (request) => {
    return readAudit(pool, parse(AuditQuery, request.query));
  });
  // The hash chain: whether it holds, signed so that its head can be kept elsewhere.
  app.get("/api/v1/audit/verify", { config: { role: "admin" } }, async () => {
    const check = { ...(await verifyAudit(pool)), checkedAt: new Date().toISOString() };
    return options.auditSigner ? options.auditSigner.sign(check) : { ...check, signature: null };
  });
  app.get("/api/v1/audit/export", { config: { role: "admin" } }, async (request) => {
    return exportAudit(pool, parse(AuditExportQuery, request.query));
  });
  // Where the audit log goes besides nightmill, and how far it got: never the addresses.
  app.get("/api/v1/audit/forwarding", { config: { role: "admin" } }, async () => ({
    targets: (await options.auditForwarding?.()) ?? [],
  }));

  app.get(
    "/api/v1/setup/backups",
    { config: { role: "admin" } },
    async (): Promise<BackupsView> => {
      const backups = await options.backups?.();
      const current = await options.settings?.load();
      return {
        tracked: backups !== undefined,
        backups: backups ?? [],
        ...(options.kubernetes ? { kubernetes: options.kubernetes } : {}),
        ...(options.copies ? { copies: options.copies.status() } : {}),
        ...(current?.config.backups.copies
          ? { copiesSettings: current.config.backups.copies }
          : {}),
        copiesChangeable:
          current !== undefined &&
          options.secrets !== undefined &&
          !current.locked &&
          current.sources.backups !== "file",
      };
    },
  );

  const onboarding = new Onboarding(pool);
  app.get("/api/v1/onboarding", { config: { role: "admin" } }, () => onboarding.read());
  app.put("/api/v1/onboarding", { config: { role: "admin" } }, async (request) =>
    onboarding.write(parse(OnboardingUpdate, request.body), accountOf(request).id),
  );

  app.get(
    "/api/v1/setup/updates",
    { config: { role: "admin" } },
    async (): Promise<UpdatesView> => {
      const status = options.updates?.status() ?? {
        enabled: false,
        current: process.env.NIGHTMILL_VERSION ?? "dev",
        latest: null,
        available: false,
        checkedAt: null,
        error: null,
      };
      return { ...status, kubernetes: options.kubernetes !== undefined };
    },
  );

  app.get(
    "/api/v1/setup/recordings",
    { config: { role: "admin" } },
    async (): Promise<RecordingsSetupView> => {
      const current = await options.settings?.load();
      const settings = current?.config.recordings ?? { keepDays: 7 };
      return {
        settings,
        changeable:
          current !== undefined &&
          options.secrets !== undefined &&
          !current.locked &&
          current.sources.recordings !== "file",
        ...(options.recordings ? await options.recordings() : {}),
      };
    },
  );

  app.post("/api/v1/setup/backups/copies/run", { config: { role: "admin" } }, async () => {
    if (options.copies === undefined) throw new ApiError(409, "copies are not set up");
    return options.copies.run();
  });

  // The secrets, for a new host: only on request, with the password again, encrypted.
  let sealing = false;
  app.post(
    "/api/v1/setup/backups/secrets",
    { config: { role: "admin" }, bodyLimit: 8 * 1024 },
    async (request, reply) => {
      const { password, passphrase } = parse(SecretsDownload, request.body);
      const account = accountOf(request);
      if (options.secretFiles === undefined) {
        throw new ApiError(409, "this nightmill has no secrets directory to download");
      }
      if (!account.hasPassword) {
        throw new ApiError(
          403,
          "only an account with a password can download the secrets: copy secrets/ on the host instead",
        );
      }
      try {
        checkPassphrase(passphrase);
      } catch (error) {
        if (error instanceof SecretsFileError) throw new ApiError(400, error.message);
        throw error;
      }
      if (passphrase === password) {
        throw new ApiError(400, "choose a passphrase other than your password");
      }
      let confirmed: boolean;
      try {
        confirmed = await accounts.checkPassword(account.email, password);
      } catch (error) {
        if (error instanceof BusyError) throw new ApiError(429, error.message);
        throw error;
      }
      if (!confirmed) {
        logger.warn("secrets download refused: wrong password", { userId: account.id });
        throw new ApiError(403, "the password is wrong");
      }
      // Deriving the key takes 128 MiB for a moment: one at a time.
      if (sealing) throw new ApiError(429, "a download is being prepared; try again in a moment");
      sealing = true;
      try {
        const files = await options.secretFiles();
        if (files.length === 0) throw new ApiError(409, "there are no secrets to download");
        const now = new Date();
        const text = await sealSecrets(files, passphrase, { from: options.publicUrl, now });
        const names = files.map(({ name }) => name);
        await audit(
          pool,
          { id: account.id, name: account.email },
          { action: "secrets.downloaded", details: { names } },
        );
        logger.warn("secrets downloaded", { userId: account.id, names });
        const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
        return reply
          .type("application/json; charset=utf-8")
          .header("content-disposition", `attachment; filename="nightmill-secrets-${stamp}.json"`)
          .header("cache-control", "no-store")
          .send(text);
      } finally {
        sealing = false;
      }
    },
  );

  // The organization's policies: what they give all of its projects, and those of each project group.
  const policies = options.settings;
  if (policies !== undefined) {
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const contentView = (part: PoliciesContent): PoliciesContentView => ({
      principles: Object.entries(part.principles)
        .map(([name, { text, required }]) => ({ name, text, required }))
        .sort(byName),
      skills: Object.entries(part.skills)
        .map(([name, { description, text, required }]) => ({ name, description, text, required }))
        .sort(byName),
      mcp: part.mcp,
      registries: part.registries,
      stages: Object.entries(part.stages)
        .map(([name, stage]) => {
          const earlier = part.stageVersions[name] ?? [];
          return {
            name,
            stage,
            pack: name.includes("/") ? (name.split("/")[0] as string) : null,
            version: currentVersion(earlier),
            earlier: earlier
              .map(({ version, stage: before, replacedBy, replacedAt }) => ({
                version,
                stage: before,
                replacedBy: replacedBy ?? null,
                replacedAt: replacedAt ?? null,
              }))
              .reverse(),
          };
        })
        .sort(byName),
      flows: Object.entries(part.flows)
        .map(([name, flow]) => ({
          name,
          pack: name.includes("/") ? (name.split("/")[0] as string) : null,
          title: flow.title ?? null,
          description: flow.description ?? null,
          versions: [...flow.versions]
            .sort((a, b) => a.version - b.version)
            .map((version) => ({
              version: version.version,
              stages: version.stages,
              edges: version.edges ?? null,
              author: version.author ?? null,
              at: version.at ?? null,
            })),
          draft:
            flow.draft === undefined
              ? null
              : {
                  stages: flow.draft.stages,
                  edges: flow.draft.edges ?? null,
                  author: flow.draft.author ?? null,
                  at: flow.draft.at ?? null,
                },
        }))
        .sort(byName),
      flowPolicy: part.flowPolicy ?? null,
      minimum: part.minimum,
      models: part.models,
      runs: part.runs,
      costs: part.costs,
      autonomy: part.autonomy,
    });
    app.get("/api/v1/policies", async (request): Promise<PoliciesView> => {
      const current = await policies.load();
      const { orgIds } = accountOf(request);
      const limited = ((await options.limited?.()) ?? [])
        .filter(({ orgId }) => orgIds.includes(orgId))
        .map(({ slug, notes }) => ({ project: slug, notes }))
        .sort((a, b) => a.project.localeCompare(b.project));
      const { groups, budget, packs, checkRegistries, ...all } = current.config.policies;
      const loaded = new Map((options.packs?.list() ?? []).map((pack) => [pack.name, pack]));
      return {
        ...contentView(all),
        budget: budget ?? null,
        checkRegistries,
        packs: Object.entries(packs)
          .map(([name, { repository, ref, scm }]) => {
            // As the server read it when it started; a change counts after the restart.
            const pack = loaded.get(name);
            const same = pack?.repository === repository && pack.ref === ref;
            return {
              name,
              repository,
              ref,
              scm: scm ?? null,
              commit: same ? (pack?.commit ?? null) : null,
              stages: same ? Object.keys(pack?.content?.stages ?? {}).sort() : [],
              flows: same ? Object.keys(pack?.content?.flows ?? {}).sort() : [],
              problem: same ? (pack?.problem ?? null) : "counts once nightmill restarts",
            };
          })
          .sort(byName),
        groups: Object.entries(groups)
          .map(([name, { description, projects, maintainers, budget, ...content }]) => ({
            name,
            description: description ?? null,
            projects,
            maintainers,
            ...contentView(content),
            budget: budget ?? null,
          }))
          .sort(byName),
        maintains:
          accountOf(request).token === undefined
            ? Object.entries(groups)
                .filter(([, group]) => maintains(group.maintainers, accountOf(request)))
                .map(([name]) => name)
                .sort()
            : [],
        projects: current.config.projects.map(({ slug }) => slug).sort(),
        projectRuns: Object.fromEntries(
          current.config.projects.flatMap(({ slug, runs }) =>
            runs === undefined ? [] : [[slug, runs]],
          ),
        ),
        projectCosts: Object.fromEntries(
          current.config.projects.flatMap(({ slug, costs }) =>
            costs === undefined ? [] : [[slug, costs]],
          ),
        ),
        costDefaults: { ...DEFAULT_COSTS },
        autonomyDefaults: { ...DEFAULT_AUTONOMY },
        projectModels: Object.fromEntries(
          current.config.projects.flatMap(({ slug, models }) =>
            models === undefined ? [] : [[slug, models]],
          ),
        ),
        limited,
        exceptions: current.config.policies.exceptions.map((exception) => ({
          ...exception,
          active: exceptionActive(exception, new Date()),
        })),
        builtinStages: [
          ...Object.entries(BUILTIN_STAGES).map(([name, { title, description }]) => ({
            name,
            title,
            description,
            kind: "review" as const,
          })),
          ...Object.entries(BUILTIN_CHECKS).map(([name, { title, description }]) => ({
            name,
            title,
            description,
            kind: "check" as const,
          })),
        ],
        builtinFlows: Object.entries(BUILTIN_FLOWS).map(([name, flow]) => {
          const latest = (flow as BuiltinFlow).versions.at(-1);
          const stages = (latest?.stages ?? {}) as Record<string, unknown>;
          const edges = latest?.edges ? [...latest.edges] : null;
          // As projects get it: with the agent that does the work, and the required stages.
          const options = scopeFactoryOptions(current.config, undefined);
          const { picture } = checkFlow(
            {
              stages: withFlowAgent(stages, options.flowAgent ?? "agent"),
              ...(edges && { edges }),
            },
            options,
          );
          return {
            name,
            title: flow.title,
            description: flow.description,
            version: latest?.version ?? 1,
            stages,
            edges,
            picture,
          };
        }),
        changeable: !current.locked && current.sources.policies !== "file",
      };
    });

    type Stored = Record<string, unknown>;
    const objectOf = (value: unknown): Stored =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? { ...(value as Stored) }
        : {};
    /**
     * Stores the policies with one part changed, as the next version of the
     * settings: a part of what all projects get, or of a project group's.
     */
    /** Changes a scope of the policies, all projects' or a group's, as a whole. */
    const changeScope = (
      request: FastifyRequest,
      group: string | undefined,
      change: (scope: Record<string, unknown>) => [Record<string, unknown>, string],
    ) =>
      storePolicies(request, (stored) => {
        const groups = objectOf(stored.groups);
        if (group !== undefined && !Object.hasOwn(groups, group)) {
          throw new ApiError(404, `there is no project group ${group} stored in nightmill`);
        }
        const scope = group === undefined ? stored : objectOf(groups[group]);
        const [changed, comment] = change(scope);
        const where = group === undefined ? "" : `project group ${group}: `;
        return [
          group === undefined ? changed : { ...stored, groups: { ...groups, [group]: changed } },
          where + comment,
        ];
      });
    const changePolicies = async <T>(
      request: FastifyRequest,
      group: string | undefined,
      part:
        | PoliciesKind
        | "mcp"
        | "registries"
        | "stages"
        | "flows"
        | "flowPolicy"
        | "minimum"
        | "models"
        | "runs"
        | "budget"
        | "costs"
        | "autonomy",
      /** The part as stored now, or undefined. */
      read: (stored: unknown) => T,
      /** The part as it is to be, and what that is for the history. */
      change: (stored: T) => [unknown, string],
    ) =>
      storePolicies(request, (stored) => {
        const groups = objectOf(stored.groups);
        if (group !== undefined && !Object.hasOwn(groups, group)) {
          throw new ApiError(404, `there is no project group ${group} stored in nightmill`);
        }
        const scope = group === undefined ? stored : objectOf(groups[group]);
        const [value, comment] = change(read(scope[part]));
        const changed = { ...scope, [part]: value };
        const where = group === undefined ? "" : `project group ${group}: `;
        return [
          group === undefined ? changed : { ...stored, groups: { ...groups, [group]: changed } },
          where + comment,
        ];
      });
    /** What a change would do to the projects of the reader's organizations: those it changes. */
    const previewOf = async (
      request: FastifyRequest,
      config: InstanceConfig,
    ): Promise<PoliciesPreviewView[]> => {
      if (options.compliance === undefined) return [];
      const { orgIds } = accountOf(request);
      const [now, then] = await Promise.all([options.compliance(), options.compliance(config)]);
      const before = new Map(now.map((each) => [each.slug, each]));
      return then
        .filter(({ orgId }) => orgIds.includes(orgId))
        .flatMap(({ slug, problem, notes }) => {
          const was = before.get(slug);
          const same =
            was !== undefined &&
            was.problem === problem &&
            JSON.stringify(was.notes) === JSON.stringify(notes);
          if (same) return [];
          return [
            {
              project: slug,
              before: { problem: was?.problem ?? null, notes: was?.notes ?? [] },
              after: { problem, notes },
            },
          ];
        });
    };
    /** Stores the policies as `change` makes them from the stored ones. */
    const storePolicies = async (
      request: FastifyRequest,
      change: (stored: Stored) => [Stored, string],
    ) => {
      const current = await policies.load();
      if (current.locked || current.sources.policies === "file") {
        throw new ApiError(409, "nightmill.yaml sets `policies`: change it there");
      }
      const latest = await policies.latest();
      const document = latest?.document ?? {};
      const [changed, comment] = change(objectOf(document.policies));
      if ((request.query as { preview?: unknown } | undefined)?.preview === "true") {
        let config: InstanceConfig;
        try {
          config = policies.preview({ ...document, policies: changed });
        } catch (error) {
          if (!(error instanceof SettingsError)) throw error;
          throw new ApiError(400, error.message);
        }
        return { preview: await previewOf(request, config) };
      }
      try {
        const version = await policies.write({
          base: latest?.version ?? 0,
          document: { ...document, policies: changed },
          author: { id: accountOf(request).id, name: accountOf(request).email },
          comment,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    };

    // Exceptions: an administrator lets a project off one rule, with a reason, an owner and an end.
    app.put("/api/v1/policies/exceptions", { config: { role: "admin" } }, async (request) => {
      const exception = parse(ExceptionInput, request.body);
      const today = new Date().toISOString().slice(0, 10);
      const latest = new Date(Date.now() + 366 * 86_400_000).toISOString().slice(0, 10);
      if (exception.expires < today) throw new ApiError(400, "expires: is over already");
      if (exception.expires > latest) throw new ApiError(400, "expires: at most a year from now");
      return storePolicies(request, (stored) => {
        const all = Array.isArray(stored.exceptions)
          ? (stored.exceptions as (typeof exception)[])
          : [];
        const others = all.filter(
          ({ project, rule }) => project !== exception.project || rule !== exception.rule,
        );
        return [
          { ...stored, exceptions: [...others, exception] },
          `exception ${exception.rule} for ${exception.project} until ${exception.expires} ${others.length < all.length ? "changed" : "added"} (${exception.owner}): ${exception.reason}`,
        ];
      });
    });
    app.delete("/api/v1/policies/exceptions", { config: { role: "admin" } }, async (request) => {
      const target = parse(ExceptionTarget, request.query);
      return storePolicies(request, (stored) => {
        const all = Array.isArray(stored.exceptions)
          ? (stored.exceptions as { project: string; rule: string }[])
          : [];
        const others = all.filter(
          ({ project, rule }) => project !== target.project || rule !== target.rule,
        );
        if (others.length === all.length) throw new ApiError(404, "there is no such exception");
        return [
          { ...stored, exceptions: others },
          `exception ${target.rule} for ${target.project} removed`,
        ];
      });
    });
    // A project's own flow, as the project would take it: with its groups' library, models,
    // minimum and required stages.
    app.post(
      "/api/v1/setup/projects/:slug/flow/check",
      { config: { role: "admin" } },
      async (request): Promise<FlowCheckView> => {
        const { slug } = parse(Slug, request.params);
        const { config } = await policies.load();
        if (!config.projects.some((project) => project.slug === slug)) {
          throw new ApiError(404, "no such project");
        }
        const flow = parse(FlowCheckInput, request.body);
        const { errors, picture } = checkFlow(flow, factoryOptions(config, slug));
        // As in its factory.yaml: checks come from the organization.
        const own = ownCheckStages(flow).map(({ path, message }) => ({
          path: path.join("."),
          message,
        }));
        return {
          problems: [...own, ...errors.map(({ path, message }) => ({ path, message }))],
          picture,
        };
      },
    );
    // The same routes for what all projects get, and for each project group.
    const scopes = [
      { prefix: "/api/v1/policies", groupOf: (_: FastifyRequest) => undefined },
      {
        prefix: "/api/v1/policies/groups/:group",
        groupOf: (request: FastifyRequest) => parse(GroupParams, request.params).group,
      },
    ];
    /** Whether the request changes a group as its maintainer, not as an administrator. */
    const asMaintainer = (request: FastifyRequest) =>
      !includesRole(accountOf(request).role, "admin");
    /** The company's own part of the policies, as they count now. */
    const companyPolicies = async () => (await policies.load()).config.policies;
    // A test call of an `external` stage, as the editor has it: only administrators define those.
    app.post("/api/v1/policies/stages/test", { config: { role: "admin" } }, async (request) => {
      const { name, stage } = parse(StageTestInput, request.body);
      const problems = checkLibraryStage(stage);
      if (problems.length > 0) {
        throw new ApiError(
          400,
          problems.map(({ path, message }) => `${path}: ${message}`).join("; "),
        );
      }
      if (stage.kind !== "external")
        throw new ApiError(400, "only an `external` stage is tried here");
      const system = externalSystemOf(stage);
      if (system === undefined) {
        throw new ApiError(
          400,
          "say whom it asks, one of `url`, `jira`, `servicenow` or `pipeline`, and its `secret`",
        );
      }
      if (options.testStage === undefined)
        throw new ApiError(404, "this nightmill tries no stages");
      try {
        return { ok: true, said: await options.testStage(name, system) };
      } catch (error) {
        return { ok: false, said: error instanceof Error ? error.message : String(error) };
      }
    });
    // Stage packs: git repositories of stages and flows, for all projects; only administrators.
    const packOf = async (name: string) => {
      const pack = (await companyPolicies()).packs[name];
      if (pack === undefined) throw new ApiError(404, `there is no stage pack ${name}`);
      return pack;
    };
    const readPackAt = async (name: string, repository: string, ref: string, scm?: string) => {
      if (options.packs === undefined)
        throw new ApiError(404, "this nightmill reads no stage packs");
      try {
        return await options.packs.read(name, repository, ref, scm);
      } catch (error) {
        throw new ApiError(
          400,
          `cannot read the stage pack: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    app.put("/api/v1/policies/packs/:name", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(PackName, request.params);
      const pack = parse(StagePackInput, request.body);
      // Read before it counts: a pack that cannot be read stops no project.
      const { commit } = await readPackAt(name, pack.repository, pack.ref, pack.scm);
      return changeScope(request, undefined, (scope) => {
        const packs = objectOf(scope.packs);
        return [
          { ...scope, packs: { ...packs, [name]: pack } },
          `stage pack ${name} ${Object.hasOwn(packs, name) ? "now at" : "added at"} ${pack.ref} (${commit.slice(0, 12)})`,
        ];
      });
    });
    // Where group maintainers' checks may take their images from: only administrators say.
    app.put("/api/v1/policies/check-registries", { config: { role: "admin" } }, async (request) => {
      const { registries } = parse(CheckRegistriesInput, request.body);
      const wanted = [...new Set(registries.map((registry) => registry.trim()))].sort();
      return changeScope(request, undefined, (scope) => {
        const before = Array.isArray(scope.checkRegistries)
          ? (scope.checkRegistries as string[])
          : [];
        const added = wanted.filter((registry) => !before.includes(registry));
        const removed = before.filter((registry) => !wanted.includes(registry));
        const said = [
          added.length > 0 && `added ${added.join(", ")}`,
          removed.length > 0 && `removed ${removed.join(", ")}`,
        ].filter(Boolean);
        return [
          { ...scope, checkRegistries: wanted },
          `registries for checks: ${said.join("; ") || "unchanged"}`,
        ];
      });
    });
    app.delete("/api/v1/policies/packs/:name", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(PackName, request.params);
      return changeScope(request, undefined, (scope) => {
        const packs = objectOf(scope.packs);
        if (!Object.hasOwn(packs, name)) {
          throw new ApiError(404, `there is no stage pack ${name} stored in nightmill`);
        }
        const { [name]: _, ...rest } = packs;
        return [{ ...scope, packs: rest }, `stage pack ${name} removed`];
      });
    });
    app.get("/api/v1/policies/packs/:name/tags", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(PackName, request.params);
      const pack = await packOf(name);
      if (options.packs === undefined)
        throw new ApiError(404, "this nightmill reads no stage packs");
      try {
        return { tags: (await options.packs.tags(pack.repository, pack.scm)).slice(0, 100) };
      } catch (error) {
        throw new ApiError(
          502,
          `cannot list the tags of ${pack.repository}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    app.post(
      "/api/v1/policies/packs/:name/preview",
      { config: { role: "admin" } },
      async (request): Promise<PackPreviewView> => {
        const { name } = parse(PackName, request.params);
        const { ref } = parse(z.strictObject({ ref: StagePackInput.shape.ref }), request.body);
        const pack = await packOf(name);
        const { commit, content } = await readPackAt(name, pack.repository, ref, pack.scm);
        const now = options.packs?.list().find((loaded) => loaded.name === name)?.content;
        return {
          commit,
          changes: packChanges(now, content).map((change) => ({
            ...change,
            before: change.before ?? null,
            after: change.after ?? null,
          })),
        };
      },
    );

    for (const { prefix, groupOf } of scopes) {
      const admin = { config: { role: "admin" } } as const;
      // A group's flows, library stages and flow policy: also its maintainers.
      const maintained =
        prefix === "/api/v1/policies"
          ? admin
          : ({
              config: { role: "viewer", groupMaintainers: true },
              preHandler: async (request: FastifyRequest) => {
                const account = accountOf(request);
                if (includesRole(account.role, "admin")) return;
                const group = groupOf(request) as string;
                const rules = (await companyPolicies()).groups[group]?.maintainers ?? [];
                if (account.token !== undefined || !maintains(rules, account)) {
                  throw new ApiError(
                    403,
                    `this takes the role admin, or maintaining the project group ${group}`,
                  );
                }
              },
            } as const);
      /** A maintainer leaves the company's library alone: a group's stage or flow of a name would replace it. */
      const notTheCompanys = async (
        request: FastifyRequest,
        kind: "stages" | "flows",
        name: string,
      ) => {
        if (!asMaintainer(request)) return;
        // Nor another group's: for a project in both, one of them would replace the other.
        const company = await companyPolicies();
        const own = groupOf(request);
        const taken = [
          company,
          ...Object.entries(company.groups).flatMap(([other, part]) =>
            other === own ? [] : [part],
          ),
        ].some((part) => Object.hasOwn(part[kind], name));
        if (taken) {
          throw new ApiError(
            403,
            `the organization's library, or another group's, has a ${kind === "stages" ? "stage" : "flow"} ${name}: as a maintainer, use another name`,
          );
        }
        // Nor what the policies require by name: a required stage, a flow the company offers.
        const parts = [company, ...Object.values(company.groups)];
        const policy = company.flowPolicy;
        const named =
          kind === "stages"
            ? parts.flatMap((part) => part.minimum.library)
            : [
                ...(policy?.offer ?? []),
                ...(policy?.flow === undefined ? [] : [policy.flow]),
                ...(policy?.rules ?? []).map(({ flow }) => flow),
              ]
                .filter((ref) => ref.startsWith("org://"))
                .map((ref) => ref.slice("org://".length).replace(/@\d+$/, ""));
        if (named.includes(name)) {
          throw new ApiError(
            403,
            `the policies require ${kind === "stages" ? "the stage" : "the flow"} org://${name}: only an administrator changes it`,
          );
        }
      };
      app.put(`${prefix}/:kind/:name`, admin, async (request) => {
        const { kind, name } = parse(PoliciesEntry, request.params);
        const body = parse(kind === "skills" ? SkillInput : PrincipleInput, request.body);
        return changePolicies(request, groupOf(request), kind, objectOf, (entries) => [
          { ...entries, [name]: body },
          `${KIND_NAMES[kind]} ${name} ${Object.hasOwn(entries, name) ? "changed" : "added"}`,
        ]);
      });
      app.delete(`${prefix}/:kind/:name`, admin, async (request) => {
        const { kind, name } = parse(PoliciesEntry, request.params);
        return changePolicies(request, groupOf(request), kind, objectOf, (entries) => {
          if (!Object.hasOwn(entries, name)) {
            throw new ApiError(404, `there is no ${KIND_NAMES[kind]} ${name} stored in nightmill`);
          }
          const { [name]: _, ...rest } = entries;
          return [rest, `${KIND_NAMES[kind]} ${name} removed`];
        });
      });
      // A check runs an image of its author's choosing on the projects' code. Maintainers of a
      // group choose only images from the registries the organization allows.
      const checksByAdmins = async (request: FastifyRequest, stages: unknown[]) => {
        if (includesRole(accountOf(request).role, "admin")) return;
        const images = stages.flatMap((stage) =>
          typeof stage === "object" &&
          stage !== null &&
          (stage as { kind?: unknown }).kind === "check"
            ? [String((stage as { image?: unknown }).image ?? "")]
            : [],
        );
        if (images.length > 0) {
          const { checkRegistries } = await companyPolicies();
          const foreign = images.find((image) => !fromCheckRegistry(image, checkRegistries));
          if (foreign !== undefined) {
            throw new ApiError(
              403,
              checkRegistries.length === 0
                ? "a `check` stage runs an image on the projects' code: an administrator adds it, or allows registries for checks"
                : `a \`check\` stage's image comes from a registry for checks: ${checkRegistries.join(", ")}`,
            );
          }
        }
        const external = stages.some(
          (stage) =>
            typeof stage === "object" &&
            stage !== null &&
            (stage as { kind?: unknown }).kind === "external" &&
            !ownPipeline(stage as Record<string, unknown>),
        );
        if (external) {
          throw new ApiError(
            403,
            "an `external` stage sends the projects' data to another system: an administrator adds it",
          );
        }
      };
      // The library of stages: projects use them as `uses: org://<name>`.
      app.put(`${prefix}/stages/:name`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "stages", name);
        const stage = parse(LibraryStageInput, request.body);
        await checksByAdmins(request, [stage]);
        // The stage it replaces stays as a version, for projects that pin it.
        return changeScope(request, groupOf(request), (scope) => {
          const entries = objectOf(scope.stages);
          const versions = objectOf(scope.stageVersions);
          const earlier = Array.isArray(versions[name])
            ? (versions[name] as { version: number }[])
            : [];
          const before = entries[name];
          const changed = before !== undefined && canonicalJson(before) !== canonicalJson(stage);
          const version = currentVersion(earlier);
          return [
            {
              ...scope,
              stages: { ...entries, [name]: stage },
              ...(changed && {
                stageVersions: {
                  ...versions,
                  [name]: [
                    ...earlier,
                    {
                      version,
                      stage: before,
                      replacedBy: accountOf(request).email,
                      replacedAt: new Date().toISOString(),
                    },
                  ],
                },
              }),
            },
            before === undefined
              ? `library stage ${name} added`
              : changed
                ? `library stage ${name} changed: version ${version + 1}`
                : `library stage ${name} saved unchanged`,
          ];
        });
      });
      app.delete(`${prefix}/stages/:name`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "stages", name);
        return changeScope(request, groupOf(request), (scope) => {
          const entries = objectOf(scope.stages);
          if (!Object.hasOwn(entries, name)) {
            throw new ApiError(404, `there is no library stage ${name} stored in nightmill`);
          }
          const { [name]: _, ...rest } = entries;
          // Its versions go with it.
          const { [name]: __, ...versions } = objectOf(scope.stageVersions);
          return [
            {
              ...scope,
              stages: rest,
              ...(scope.stageVersions !== undefined && { stageVersions: versions }),
            },
            `library stage ${name} removed`,
          ];
        });
      });
      // The organization's flows. A change is a draft; publishing makes it the next version,
      // which projects that follow the flow take, and those that pin one do not.
      // Reads only: anyone who reads the policies may see how a flow would run.
      app.post(
        `${prefix}/flows/check`,
        { config: { role: "viewer" } },
        async (request): Promise<FlowCheckView> => {
          const group = groupOf(request);
          const { config } = await policies.load();
          if (group !== undefined && !Object.hasOwn(config.policies.groups, group)) {
            throw new ApiError(404, `there is no project group ${group}`);
          }
          const flow = parse(FlowCheckInput, request.body);
          const { errors, picture } = checkFlow(flow, scopeFactoryOptions(config, group));
          return { problems: errors.map(({ path, message }) => ({ path, message })), picture };
        },
      );
      app.put(`${prefix}/flows/:name`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "flows", name);
        const { title, description, stages, edges } = parse(LibraryFlowInput, request.body);
        await checksByAdmins(request, Object.values(stages));
        const author = accountOf(request).email;
        return changePolicies(request, groupOf(request), "flows", objectOf, (entries) => {
          const flow = objectOf(entries[name]);
          const next = {
            ...flow,
            ...(title !== undefined && { title: title ?? undefined }),
            ...(description !== undefined && { description: description ?? undefined }),
            versions: Array.isArray(flow.versions) ? flow.versions : [],
            draft: { stages, ...(edges && { edges }), author, at: new Date().toISOString() },
          };
          return [
            { ...entries, [name]: JSON.parse(JSON.stringify(next)) },
            `flow ${name}: draft ${Object.hasOwn(entries, name) ? "changed" : "added"}`,
          ];
        });
      });
      app.post(`${prefix}/flows/:name/publish`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "flows", name);
        const author = accountOf(request).email;
        return changePolicies(request, groupOf(request), "flows", objectOf, (entries) => {
          const flow = objectOf(entries[name]);
          const draft = objectOf(flow.draft);
          if (!Object.hasOwn(entries, name) || flow.draft === undefined) {
            throw new ApiError(404, `the flow ${name} has no draft to publish`);
          }
          const versions = Array.isArray(flow.versions)
            ? (flow.versions as { version: number }[])
            : [];
          const version = Math.max(0, ...versions.map((each) => each.version)) + 1;
          const { draft: _, ...rest } = flow;
          const published = {
            version,
            stages: draft.stages,
            ...(draft.edges !== undefined && { edges: draft.edges }),
            author,
            at: new Date().toISOString(),
          };
          return [
            { ...entries, [name]: { ...rest, versions: [...versions, published] } },
            `flow ${name}: version ${version} published`,
          ];
        });
      });
      app.delete(`${prefix}/flows/:name/draft`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "flows", name);
        return changePolicies(request, groupOf(request), "flows", objectOf, (entries) => {
          const flow = objectOf(entries[name]);
          if (!Object.hasOwn(entries, name) || flow.draft === undefined) {
            throw new ApiError(404, `the flow ${name} has no draft`);
          }
          const { draft: _, ...rest } = flow;
          return [{ ...entries, [name]: rest }, `flow ${name}: draft dropped`];
        });
      });
      app.put(`${prefix}/flow-policy`, maintained, async (request) => {
        const { mode, offer = [], flow, rules = [] } = parse(FlowPolicyInput, request.body);
        if (asMaintainer(request)) {
          const looser = looserFlowPolicy((await companyPolicies()).flowPolicy, {
            mode,
            offer,
            flow: flow ?? undefined,
            rules,
          });
          if (looser !== undefined) throw new ApiError(403, looser);
        }
        const said =
          mode === "open"
            ? "projects choose any flow"
            : mode === "choose"
              ? `projects choose among ${offer.join(", ")}`
              : `flow ${flow ?? "(none)"} enforced${rules.length > 0 ? `, ${rules.length} by labels` : ""}`;
        return changePolicies(request, groupOf(request), "flowPolicy", objectOf, () => [
          mode === "open"
            ? { mode }
            : mode === "choose"
              ? { mode, offer }
              : { mode, ...(flow && { flow }), rules },
          `flow policy: ${said}`,
        ]);
      });
      app.delete(`${prefix}/flow-policy`, maintained, async (request) =>
        changePolicies(request, groupOf(request), "flowPolicy", objectOf, () => [
          undefined,
          "flow policy removed",
        ]),
      );
      app.delete(`${prefix}/flows/:name`, maintained, async (request) => {
        const { name } = parse(LibraryStageName, request.params);
        await notTheCompanys(request, "flows", name);
        return changePolicies(request, groupOf(request), "flows", objectOf, (entries) => {
          if (!Object.hasOwn(entries, name)) {
            throw new ApiError(404, `there is no flow ${name} stored in nightmill`);
          }
          const { [name]: _, ...rest } = entries;
          return [rest, `flow ${name} removed`];
        });
      });
      app.put(`${prefix}/minimum`, admin, async (request) => {
        const minimum = parse(PoliciesMinimum, request.body);
        const said = [
          minimum.gate === "review" ? "auto gates count as review" : "auto gates allowed",
          `approve up to ${minimum.autoApprove} risk by itself`,
          minimum.autoMerge ? "merging by itself allowed" : "no merging by itself",
          ...(minimum.fixedAgents === undefined
            ? []
            : [minimum.fixedAgents ? "stages choose only their agent" : "stages may set a model"]),
          ...(minimum.stages === undefined
            ? []
            : [
                minimum.stages.length === 0
                  ? "no built-in stages required"
                  : `required stages ${minimum.stages.join(", ")}`,
              ]),
          ...(minimum.library === undefined
            ? []
            : [
                minimum.library.length === 0
                  ? "no library stages required"
                  : `required library stages ${minimum.library.map((name) => `org://${name}`).join(", ")}`,
              ]),
          ...(minimum.suites === undefined
            ? []
            : [
                Object.keys(minimum.suites).length === 0
                  ? "no checks required"
                  : `required checks ${Object.keys(minimum.suites).join(", ")}`,
              ]),
          ...(minimum.networks === undefined
            ? []
            : [
                minimum.networks === null
                  ? "any network profile"
                  : `only the network profiles ${minimum.networks.join(", ") || "(none)"}`,
              ]),
        ];
        return changePolicies(
          request,
          groupOf(request),
          "minimum",
          (stored) => objectOf(stored),
          (stored) => [
            {
              gate: minimum.gate,
              autoApprove: minimum.autoApprove,
              autoMerge: minimum.autoMerge,
              ...(minimum.stages === undefined
                ? Array.isArray(stored.stages) && { stages: stored.stages }
                : { stages: minimum.stages }),
              ...(minimum.library === undefined
                ? Array.isArray(stored.library) && { library: stored.library }
                : minimum.library.length > 0 && { library: minimum.library }),
              ...(minimum.suites === undefined
                ? stored.suites !== undefined && { suites: stored.suites }
                : Object.keys(minimum.suites).length > 0 && { suites: minimum.suites }),
              ...(minimum.networks === undefined
                ? stored.networks !== undefined && { networks: stored.networks }
                : minimum.networks !== null && { networks: minimum.networks }),
              ...((minimum.fixedAgents ?? stored.fixedAgents === true) && { fixedAgents: true }),
            },
            `minimum gates: ${said.join(", ")}`,
          ],
        );
      });
      app.put(`${prefix}/budget`, admin, async (request) => {
        const budget = budgetToStore(parse(BudgetInput, request.body));
        return changePolicies(
          request,
          groupOf(request),
          "budget",
          () => undefined,
          () => [budget, `budget: ${budget === undefined ? "none" : describeBudget(budget)}`],
        );
      });
      app.put(`${prefix}/costs`, admin, async (request) => {
        const costs = costsToStore(parse(CostRulesInput, request.body)) ?? {};
        return changePolicies(
          request,
          groupOf(request),
          "costs",
          () => undefined,
          () => [costs, `costs: ${describeCosts(costs)}`],
        );
      });
      app.put(`${prefix}/autonomy`, admin, async (request) => {
        const rules = autonomyToStore(parse(AutonomyRulesInput, request.body));
        return changePolicies(
          request,
          groupOf(request),
          "autonomy",
          () => undefined,
          () => [rules, `autonomy: ${describeAutonomy(rules)}`],
        );
      });
      app.put(`${prefix}/runs`, admin, async (request) => {
        const runs = runsToStore(parse(RunRulesInput, request.body)) ?? {};
        return changePolicies(
          request,
          groupOf(request),
          "runs",
          () => undefined,
          () => [runs, `runs: ${describeRuns(runs)}`],
        );
      });
      app.put(`${prefix}/models`, admin, async (request) => {
        const models = parse(ModelRulesInput, request.body);
        return changePolicies(request, groupOf(request), "models", objectOf, (stored) => {
          const kept = modelsToStore(models, stored);
          return [kept, `models: ${describeModels(kept)}`];
        });
      });
      app.put(`${prefix}/mcp`, admin, async (request) => {
        const { servers } = parse(PoliciesMcp, request.body);
        const wanted = [...new Set(servers)].sort();
        return changePolicies(
          request,
          groupOf(request),
          "mcp",
          (stored) => (Array.isArray(stored) ? (stored as string[]) : []),
          (before) => {
            const added = wanted.filter((name) => !before.includes(name));
            const removed = before.filter((name) => !wanted.includes(name));
            const said = [
              added.length > 0 && `added ${added.join(", ")}`,
              removed.length > 0 && `removed ${removed.join(", ")}`,
            ].filter(Boolean);
            return [wanted, `MCP servers: ${said.join("; ") || "unchanged"}`];
          },
        );
      });
      // Which runs may read a private registry with its credential: the company's or a group's.
      app.put(`${prefix}/registries`, admin, async (request) => {
        const { registries } = parse(PoliciesRegistries, request.body);
        const wanted = [...new Set(registries)].sort();
        return changePolicies(
          request,
          groupOf(request),
          "registries",
          (stored) => (Array.isArray(stored) ? (stored as string[]) : []),
          (before) => {
            const added = wanted.filter((name) => !before.includes(name));
            const removed = before.filter((name) => !wanted.includes(name));
            const said = [
              added.length > 0 && `added ${added.join(", ")}`,
              removed.length > 0 && `removed ${removed.join(", ")}`,
            ].filter(Boolean);
            return [wanted, `package registries: ${said.join("; ") || "unchanged"}`];
          },
        );
      });
    }

    /** Changes one part of a project stored in nightmill; `undefined` takes it away. */
    const changeProject = async (
      request: FastifyRequest,
      slug: string,
      key: string,
      change: (before: unknown) => [value: unknown, comment: string],
    ) => {
      const current = await policies.load();
      if (current.locked || current.sources.projects === "file") {
        throw new ApiError(409, "nightmill.yaml sets the projects: change it there");
      }
      const latest = await policies.latest();
      const document = latest?.document ?? {};
      const stored = Array.isArray(document.projects) ? [...(document.projects as Stored[])] : [];
      const at = stored.findIndex((each) => objectOf(each).slug === slug);
      if (at < 0) throw new ApiError(404, `there is no project ${slug} stored in nightmill`);
      const { [key]: before, ...rest } = objectOf(stored[at]);
      const [value, comment] = change(before);
      stored[at] = value === undefined ? rest : { ...rest, [key]: value };
      try {
        const version = await policies.write({
          base: latest?.version ?? 0,
          document: { ...document, projects: stored },
          author: { id: accountOf(request).id, name: accountOf(request).email },
          comment: `project ${slug}: ${comment}`,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    };

    // A project's own cost limit per ticket and alert for unusual costs: before its groups' and the policies'.
    app.put("/api/v1/projects/:slug/costs", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(ProjectParams, request.params);
      const costs = costsToStore(parse(CostRulesInput, request.body));
      return changeProject(request, slug, "costs", () => [costs, `costs: ${describeCosts(costs)}`]);
    });

    // A project's own limit of runs at once and priority: before those of its groups and the policies.
    app.put("/api/v1/projects/:slug/runs", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(ProjectParams, request.params);
      const runs = runsToStore(parse(RunRulesInput, request.body));
      return changeProject(request, slug, "runs", () => [
        runs,
        `runs ${runs === undefined ? "as its groups' and the policies'" : describeRuns(runs)}`,
      ]);
    });

    // A project's own models: before those of the policies.
    app.put("/api/v1/projects/:slug/models", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(ProjectParams, request.params);
      const models = parse(ModelRulesInput, request.body);
      return changeProject(request, slug, "models", (before) => {
        const kept = modelsToStore(models, before);
        const empty =
          Object.keys(kept.aliases).length === 0 &&
          kept.allowed.length === 0 &&
          kept.fallbacks === undefined;
        return empty
          ? [undefined, "models as the policies'"]
          : [kept, `models ${describeModels(kept)}`];
      });
    });

    // Project groups themselves: what they are for, and their projects.
    app.put("/api/v1/policies/groups/:group", { config: { role: "admin" } }, async (request) => {
      const { group } = parse(GroupParams, request.params);
      const { description, projects, maintainers } = parse(GroupInput, request.body);
      return storePolicies(request, (stored) => {
        const groups = objectOf(stored.groups);
        const before = objectOf(groups[group]);
        const exists = Object.hasOwn(groups, group);
        const { description: _, maintainers: kept, ...rest } = before;
        const who = maintainers === undefined ? kept : [...new Set(maintainers)].sort();
        const changed = {
          ...rest,
          ...(description ? { description } : {}),
          projects: [...new Set(projects)].sort(),
          ...(Array.isArray(who) && who.length > 0 && { maintainers: who }),
        };
        const said = Array.isArray(who) && who.length > 0 ? `; maintainers ${who.join(", ")}` : "";
        return [
          { ...stored, groups: { ...groups, [group]: changed } },
          `project group ${group} ${exists ? "changed" : "added"}: projects ${changed.projects.join(", ") || "none"}${said}`,
        ];
      });
    });
    app.delete("/api/v1/policies/groups/:group", { config: { role: "admin" } }, async (request) => {
      const { group } = parse(GroupParams, request.params);
      return storePolicies(request, (stored) => {
        const groups = objectOf(stored.groups);
        if (!Object.hasOwn(groups, group)) {
          throw new ApiError(404, `there is no project group ${group} stored in nightmill`);
        }
        const { [group]: _, ...rest } = groups;
        return [{ ...stored, groups: rest }, `project group ${group} removed`];
      });
    });
  }

  app.get("/api/v1/session", async (request) => session(accountOf(request)));

  // API tokens: only administrators make them, and only while signed in, as
  // no token may make tokens (it is not among TOKEN_ROUTES).
  // Signing in a command line through the browser: the command line starts and polls,
  // the person confirms on nightmill's page, signed in.
  app.post("/api/v1/cli/logins", { config: { public: true } }, async (request, reply) => {
    const { name } = parse(CliLoginStart, request.body);
    try {
      const started = await cliLogins.start(name, request.ip);
      const url = new URL("/cli-login", publicUrl);
      url.searchParams.set("code", started.code);
      return reply.code(201).send({ ...started, url: url.href, interval: 2 });
    } catch (error) {
      if (error instanceof CliLoginsBusy) throw new ApiError(429, error.message);
      throw error;
    }
  });
  app.post("/api/v1/cli/logins/:id/token", { config: { public: true } }, async (request, reply) => {
    const { id } = parse(CliLoginId, request.params);
    const { secret } = parse(CliLoginPoll, request.body);
    const result = await cliLogins.poll(id, secret, async ({ userId, groups }, name) => {
      const person = await accounts.byUser(userId, groups);
      if (person === undefined) return undefined;
      const { token } = await tokens.createPersonal({ name, days: CLI_TOKEN_DAYS }, person);
      logger.info("command line signed in", { userId, name });
      return { token, email: person.email };
    });
    if (result.state === "pending") return reply.code(202).send({ state: "pending" });
    if (result.state === "denied")
      throw new ApiError(403, "the sign-in was refused in the browser");
    if (result.state === "gone") throw new ApiError(404, "no such sign-in waits: start again");
    return { token: result.token, email: result.email };
  });
  app.get("/api/v1/cli/logins/:code", async (request) => {
    const { code } = parse(CliLoginCode, request.params);
    const found = await cliLogins.find(code);
    if (found === undefined) throw new ApiError(404, "no sign-in waits for this code; start again");
    return found;
  });
  app.post("/api/v1/cli/logins/:code", { config: { role: "viewer" } }, async (request, reply) => {
    const { code } = parse(CliLoginCode, request.params);
    const { approve } = parse(CliLoginDecision, request.body);
    const account = accountOf(request);
    if (approve && account.token !== undefined) {
      throw new ApiError(403, "a token cannot make tokens");
    }
    const decided = await cliLogins.decide(
      code,
      approve ? { userId: account.id, groups: account.groups ?? [] } : "deny",
    );
    if (!decided) throw new ApiError(404, "no sign-in waits for this code; start again");
    return reply.code(204).send();
  });

  // nightmill as an MCP server, for assistants acting as the person (see mcp.ts),
  // and OAuth for them to get a personal token with the person's consent (oauth.ts).
  const mcpUrl = new URL("/api/v1/mcp", publicUrl).href;
  const issuer = publicUrl.origin;
  const protectedResource = {
    resource: mcpUrl,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "nightmill",
    resource_documentation: "https://nightmill.io/docs/main/assistants.html",
  };
  app.get(
    "/.well-known/oauth-protected-resource",
    { config: { public: true } },
    async () => protectedResource,
  );
  app.get(
    "/.well-known/oauth-protected-resource/api/v1/mcp",
    { config: { public: true } },
    async () => protectedResource,
  );
  app.get("/.well-known/oauth-authorization-server", { config: { public: true } }, async () => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [],
  }));
  const oauthFailure = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof OAuthProblem)) throw error;
    return reply.code(error.status).send({ error: error.code, error_description: error.message });
  };
  app.post("/oauth/register", { config: { public: true } }, async (request, reply) => {
    const body = OAuthRegistration.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: "invalid_client_metadata",
        error_description: "send client_name and redirect_uris",
      });
    }
    const name = body.data.client_name ?? "An app";
    try {
      const client = await oauth.register(
        { name, redirectUris: body.data.redirect_uris },
        request.ip,
      );
      return reply.code(201).send({
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        client_name: name,
        redirect_uris: body.data.redirect_uris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    } catch (error) {
      return oauthFailure(reply, error);
    }
  });
  app.get("/oauth/authorize", { config: { public: true } }, async (request, reply) => {
    const query = OAuthAuthorize.safeParse(request.query);
    if (!query.success) {
      throw new ApiError(400, "this sign-in link is incomplete: start again from the app");
    }
    const { client_id, redirect_uri, code_challenge, code_challenge_method, response_type, state } =
      query.data;
    let id: string;
    try {
      id = await oauth.start({
        clientId: client_id,
        redirectUri: redirect_uri,
        codeChallenge: code_challenge,
        state,
      });
    } catch (error) {
      // Before the app and its address are known, the browser stays here.
      if (error instanceof OAuthProblem)
        throw new ApiError(400, `${error.message}: start again from the app`);
      throw error;
    }
    if (response_type !== "code" || code_challenge_method !== "S256") {
      const decided = await oauth.decide(id, "deny");
      return reply.redirect(decided ?? "/");
    }
    return reply.redirect(`/connect?request=${encodeURIComponent(id)}`);
  });
  app.get("/api/v1/oauth/requests/:id", async (request) => {
    const { id } = parse(OAuthRequestId, request.params);
    const found = await oauth.find(id);
    if (found === undefined) throw new ApiError(404, "nothing waits: start again from the app");
    return found;
  });
  app.post("/api/v1/oauth/requests/:id", { config: { role: "viewer" } }, async (request) => {
    const { id } = parse(OAuthRequestId, request.params);
    const { approve } = parse(CliLoginDecision, request.body);
    const account = accountOf(request);
    if (approve && account.token !== undefined)
      throw new ApiError(403, "a token cannot make tokens");
    const redirect = await oauth.decide(
      id,
      approve ? { userId: account.id, groups: account.groups ?? [] } : "deny",
    );
    if (redirect === undefined) throw new ApiError(404, "nothing waits: start again from the app");
    if (approve) logger.info("an app may act for a person", { userId: account.id });
    return { redirect };
  });
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 16 * 1024 },
      (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
    );
    scope.post("/oauth/token", { config: { public: true } }, async (request, reply) => {
      const body = OAuthToken.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({
          error: body.error.issues.some((issue) => issue.path[0] === "grant_type")
            ? "unsupported_grant_type"
            : "invalid_request",
          error_description:
            "send grant_type authorization_code, code, redirect_uri, client_id and code_verifier",
        });
      }
      try {
        const approval = await oauth.exchange({
          code: body.data.code,
          clientId: body.data.client_id,
          redirectUri: body.data.redirect_uri,
          codeVerifier: body.data.code_verifier,
        });
        const person = await accounts.byUser(approval.userId, approval.groups);
        if (person === undefined) {
          throw new OAuthProblem("invalid_grant", "the person no longer has access");
        }
        const name = tokenNameFor(approval.client, approval.clientId);
        const { token } = await tokens.createPersonal({ name, days: MCP_TOKEN_DAYS }, person);
        logger.info("an app signed in for a person", { userId: person.id, name });
        return reply.header("pragma", "no-cache").send({
          access_token: token,
          token_type: "Bearer",
          expires_in: MCP_TOKEN_DAYS * 24 * 3600,
        });
      } catch (error) {
        return oauthFailure(reply, error);
      }
    });
  });
  // Every account may call it: each tool is checked again by the route it calls.
  app.post("/api/v1/mcp", { config: { role: "viewer" } }, async (request, reply) => {
    // Only with a token: a web page in the person's browser never drives it with their session.
    if (!/^Bearer /i.test(request.headers.authorization ?? "")) {
      throw new ApiError(401, "an assistant signs in with a token, through OAuth");
    }
    const call: CallApi = async (method, path, body) => {
      const answer = await app.inject({
        method,
        url: `/api/v1${path}`,
        remoteAddress: request.ip,
        headers: {
          ...(request.headers.host && { host: request.headers.host }),
          ...(request.headers.authorization && { authorization: request.headers.authorization }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { payload: JSON.stringify(body) }),
      });
      let parsed: unknown;
      try {
        parsed = answer.body === "" ? undefined : JSON.parse(answer.body);
      } catch {
        parsed = undefined;
      }
      return { status: answer.statusCode, body: parsed };
    };
    const answered = await answerMcp(request.body, call, process.env.NIGHTMILL_VERSION ?? "dev");
    if (answered === undefined) return reply.code(202).send();
    return answered;
  });
  app.get("/api/v1/mcp", { config: { public: true } }, async (_request, reply) =>
    reply
      .code(405)
      .header("allow", "POST")
      .send({ error: "nightmill's MCP server takes POST only" }),
  );

  // A person's own tokens, such as of the command lines they signed in.
  app.get("/api/v1/session/tokens", async (request) => ({
    tokens: await tokens.listPersonal(accountOf(request).id),
  }));
  app.delete(
    "/api/v1/session/tokens/:id",
    { config: { role: "viewer" } },
    async (request, reply) => {
      const { id } = parse(Id, request.params);
      if (!(await tokens.revokePersonal(id, accountOf(request).id, actorOf(request)))) {
        throw new ApiError(404, "no such token of yours");
      }
      return reply.code(204).send();
    },
  );
  // Push messages to the person's own browsers and phones.
  const PushSubscription = z.strictObject({
    endpoint: z.url().max(1000),
    keys: z.strictObject({
      p256dh: z.base64url().length(87),
      auth: z.base64url().length(22),
    }),
    label: z.string().trim().min(1).max(100),
  });
  const pushOf = () => {
    if (options.push?.publicKey === undefined) {
      throw new ApiError(
        409,
        "push messages are off: they need the secrets key and an https address",
      );
    }
    return options.push;
  };
  app.get("/api/v1/push", { config: { role: "viewer" } }, async (request) => ({
    publicKey: options.push?.publicKey ?? null,
    subscriptions: options.push ? await options.push.list(accountOf(request).id) : [],
  }));
  app.post("/api/v1/push/subscriptions", { config: { role: "viewer" } }, async (request, reply) => {
    const { endpoint, keys, label } = parse(PushSubscription, request.body);
    const id = await pushOf()
      .subscribe(accountOf(request).id, { endpoint, ...keys, label })
      .catch((error: unknown) => {
        throw new ApiError(400, error instanceof Error ? error.message : String(error));
      });
    return reply.code(201).send({ id });
  });
  app.delete(
    "/api/v1/push/subscriptions/:id",
    { config: { role: "viewer" } },
    async (request, reply) => {
      const { id } = parse(Id, request.params);
      if (!(await pushOf().unsubscribe(accountOf(request).id, id))) {
        throw new ApiError(404, "no such browser of yours");
      }
      return reply.code(204).send();
    },
  );
  app.post("/api/v1/push/test", { config: { role: "viewer" } }, async (request) =>
    pushOf().test(accountOf(request).id),
  );
  /** Whom a push about a ticket that waits goes to: those who may do what it waits for. */
  options.push?.setAudience(async (waiting, userIds) => {
    const { rows } = await pool.query<{ user_id: string; groups: string[] }>(
      `select u.id as user_id, coalesce((select s.groups from sessions s where s.user_id = u.id
                                order by s.last_seen_at desc limit 1), '{}') as groups
         from users u where u.id = any($1)`,
      [userIds],
    );
    const people: string[] = [];
    for (const { user_id, groups } of rows) {
      const account = await accounts.byUser(user_id, groups);
      if (account === undefined || !sees(account, waiting.project)) continue;
      if (waiting.for === "blocked") {
        // Only administrators start a blocked ticket again.
        if (includesRole(account.role, "admin")) people.push(user_id);
        continue;
      }
      const may = await mayView(account, { id: waiting.ticket.id, project: waiting.project }).catch(
        () => NOTHING_MAY,
      );
      if (waiting.for === "question" ? may.answer : may.decide) people.push(user_id);
    }
    return people;
  });

  // Tickets a person put aside in Needs you, until a time.
  app.get("/api/v1/snoozes", { config: { role: "viewer" } }, async (request) => {
    const { rows } = await pool.query<{ ticket_id: string; since: Date; until: Date }>(
      `select ticket_id, since, until from ticket_snoozes where user_id = $1 and until > now()`,
      [accountOf(request).id],
    );
    return {
      snoozes: rows.map((row) => ({
        ticketId: row.ticket_id,
        since: row.since.toISOString(),
        until: row.until.toISOString(),
      })),
    };
  });
  const Snooze = z.strictObject({ until: z.iso.datetime({ offset: true }) });
  const ticketViewer = { config: { role: "viewer", inProject: true } } as const;
  app.put("/api/v1/tickets/:id/snooze", ticketViewer, async (request, reply) => {
    const until = new Date(parse(Snooze, request.body).until);
    const ahead = until.getTime() - Date.now();
    if (ahead <= 0 || ahead > 31 * 24 * 3600 * 1000) {
      throw new ApiError(400, "until must be in the next 31 days");
    }
    const ticket = await ticketOf(request);
    if (ticket.status !== "waiting")
      throw new ApiError(409, "only a ticket that waits is put aside");
    await pool.query(
      `insert into ticket_snoozes (user_id, ticket_id, since, until) values ($1, $2, $3, $4)
       on conflict (user_id, ticket_id) do update set since = $3, until = $4`,
      [accountOf(request).id, ticket.id, ticket.since, until],
    );
    // Those that are over go too, now and then.
    await pool.query("delete from ticket_snoozes where until < now() - interval '1 day'");
    return reply.code(204).send();
  });
  app.delete("/api/v1/tickets/:id/snooze", ticketViewer, async (request, reply) => {
    const ticket = await ticketOf(request);
    await pool.query("delete from ticket_snoozes where user_id = $1 and ticket_id = $2", [
      accountOf(request).id,
      ticket.id,
    ]);
    return reply.code(204).send();
  });

  // Signing out a command line: its token, with itself.
  app.delete("/api/v1/session/token", { config: { role: "viewer" } }, async (request, reply) => {
    const account = accountOf(request);
    if (account.token?.personal !== true) {
      throw new ApiError(400, "only a personal token signs itself out");
    }
    await tokens.revokePersonal(account.token.id, account.id, actorOf(request));
    return reply.code(204).send();
  });

  app.get("/api/v1/tokens", { config: { role: "admin" } }, async (request) => ({
    tokens: await tokens.list(accountOf(request).orgIds),
  }));
  app.post("/api/v1/tokens", { config: { role: "admin" } }, async (request, reply) => {
    const input = parse(TokenInput, request.body);
    try {
      const { token, view } = await tokens.create(input, accountOf(request));
      logger.info("API token created", {
        name: input.name,
        role: input.role,
        by: accountOf(request).id,
      });
      return reply.code(201).send({ ...view, token });
    } catch (error) {
      if (error instanceof TokenProblem) throw new ApiError(400, error.message);
      throw error;
    }
  });
  app.delete("/api/v1/tokens/:name", { config: { role: "admin" } }, async (request, reply) => {
    const { name } = parse(TokenParams, request.params);
    if (!(await tokens.revoke(name, accountOf(request).orgIds, actorOf(request)))) {
      throw new ApiError(404, `no token named ${name}`);
    }
    logger.info("API token revoked", { name, by: accountOf(request).id });
    return reply.code(204).send();
  });

  // People: what `nightmill user` does on the command line, for administrators.
  // Nobody changes their own role or removes themselves here, and the last
  // administrator stays; the command line can still do both.
  const otherThanYou = (request: FastifyRequest, email: string) => {
    if (email.toLowerCase() === accountOf(request).email.toLowerCase()) {
      throw new ApiError(400, "ask another administrator to change your own account");
    }
  };
  const accountAction = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AccountError) throw new ApiError(400, error.message);
      throw error;
    }
  };
  /** How many accounts have each role. */
  const peopleWithRoles = async (): Promise<Map<string, number>> => {
    const { rows } = await pool.query<{ role: string; people: number }>(
      "select role, count(distinct user_id)::int as people from memberships group by role",
    );
    return new Map(rows.map(({ role, people }) => [role, people]));
  };
  app.get("/api/v1/roles", async (): Promise<RolesView> => {
    const held = await peopleWithRoles();
    const current = await options.settings?.load();
    return {
      roles: Object.entries(accounts.roles.roles).map(([name, role]) => ({
        name,
        title: role.title,
        description: role.description ?? null,
        access: role.access,
        gates: GATE_KINDS.filter((kind) => role.gates.includes(kind)),
        answers: role.answers,
        builtIn: Object.hasOwn(BUILT_IN_ROLES, name),
        people: held.get(name) ?? 0,
      })),
      changeable: current !== undefined && !current.locked && current.sources.roles !== "file",
    };
  });
  app.get("/api/v1/users", { config: { role: "admin" } }, async () => ({
    users: (await accounts.list()).map(
      ({ email, name, role, roles, local, lastSeenAt }): UserView => ({
        email,
        name,
        role: role ?? null,
        roles,
        login: local ? "password" : "provider",
        lastSeenAt: lastSeenAt?.toISOString() ?? null,
      }),
    ),
  }));
  app.post("/api/v1/users", { config: { role: "admin" } }, async (request, reply) => {
    const { email, name, role } = parse(NewUser, request.body);
    const by = actorOf(request);
    const password = await accountAction(() => accounts.add(email, name, role, { by }));
    logger.info("account added", { email, role, by: accountOf(request).id });
    return reply.code(201).send({ password } satisfies NewPasswordView);
  });
  app.put("/api/v1/users/:email/role", { config: { role: "admin" } }, async (request, reply) => {
    const { email } = parse(EmailParam, request.params);
    const { role } = parse(RoleChange, request.body);
    otherThanYou(request, email);
    await accountAction(() =>
      accounts.setRole(email, role, { keepAnAdmin: true, by: actorOf(request) }),
    );
    logger.info("role changed", { email, role, by: accountOf(request).id });
    return reply.code(204).send();
  });
  app.post("/api/v1/users/:email/password", { config: { role: "admin" } }, async (request) => {
    const { email } = parse(EmailParam, request.params);
    otherThanYou(request, email);
    const password = await accountAction(() =>
      accounts.resetPassword(email, { by: actorOf(request) }),
    );
    logger.info("password reset", { email, by: accountOf(request).id });
    return { password } satisfies NewPasswordView;
  });
  app.delete("/api/v1/users/:email", { config: { role: "admin" } }, async (request, reply) => {
    const { email } = parse(EmailParam, request.params);
    otherThanYou(request, email);
    await accountAction(() => accounts.remove(email, { keepAnAdmin: true, by: actorOf(request) }));
    logger.info("account removed", { email, by: accountOf(request).id });
    return reply.code(204).send();
  });
  app.delete("/api/v1/session", { config: { role: "viewer" } }, async (request, reply) => {
    await accounts.logout(request.cookies[cookieName] as string);
    reply.clearCookie(cookieName, cookieOptions);
    return reply.code(204).send();
  });

  app.post("/api/v1/password", { config: { role: "viewer" } }, async (request, reply) => {
    const { current, password } = parse(PasswordChange, request.body);
    const { id, email } = accountOf(request);
    const token = request.cookies[cookieName] as string;
    let changed: boolean;
    try {
      changed = await accounts.changePassword(email, { current, next: password, token });
    } catch (error) {
      if (error instanceof BusyError) throw new ApiError(429, error.message);
      if (error instanceof AccountError) throw new ApiError(400, error.message);
      throw error;
    }
    if (!changed) {
      logger.warn("password change refused", { userId: id });
      // Not 401: the login itself is still valid.
      throw new ApiError(403, "the current password is wrong");
    }
    logger.info("password changed", { userId: id });
    return reply.code(204).send();
  });

  app.get("/api/v1/projects", async (request) => {
    const admin = accountOf(request).role === "admin";
    const projects = (
      await readProjects(
        pool,
        accountOf(request).orgIds,
        options.budgetOf,
        options.isConfigured,
        visibleOf(accountOf(request)),
      )
    ).map((project) =>
      admin || project.problem === null
        ? project
        : { ...project, problem: { ...project.problem, reason: null } },
    );
    const { autonomyOf } = options;
    if (autonomyOf === undefined) return { projects };
    return {
      projects: await Promise.all(
        projects.map(async (project) =>
          project.removed
            ? project
            : {
                ...project,
                autonomy: (await autonomyOf(project.slug).catch(() => undefined)) ?? null,
              },
        ),
      ),
    };
  });
  /** The project's row, if the account may see it and it is still configured. */
  const visibleProject = async (slug: string, orgIds: string[], account?: Account) => {
    if (account !== undefined && !sees(account, slug)) throw new ApiError(404, "no such project");
    const { rows } = await pool.query<{ id: string; orgId: string }>(
      `select id, org_id as "orgId" from projects where slug = $1 and org_id = any($2)`,
      [slug, orgIds],
    );
    const project = rows[0];
    if (project === undefined || !options.isConfigured(slug)) {
      throw new ApiError(404, "no such project");
    }
    return project;
  };
  const readinessOf = async (slug: string): Promise<Readiness> => {
    let found: Readiness | undefined;
    try {
      found = await options.readinessOf?.(slug);
    } catch (error) {
      logger.warn("cannot check the readiness", {
        project: slug,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw new ApiError(502, "cannot read the repository; the server's log says why");
    }
    if (found === undefined) throw new ApiError(404, "no such project");
    return found;
  };
  app.get(
    "/api/v1/projects/:slug/readiness",
    { config: { role: "reviewer", inProject: true } },
    async (request) => {
      const { slug } = parse(Slug, request.params);
      await visibleProject(slug, accountOf(request).orgIds, accountOf(request));
      return { readiness: await readinessOf(slug) };
    },
  );
  // Tickets for what is missing, worked on by the project's task `on: { readiness: true }`.
  app.post(
    "/api/v1/projects/:slug/readiness/tickets",
    { config: { role: "admin", inProject: true } },
    async (request) => {
      const { slug } = parse(Slug, request.params);
      const { keys } = parse(ReadinessTickets, request.body ?? {});
      const project = await visibleProject(slug, accountOf(request).orgIds);
      const task = (await options.tasks()).find(
        (each) => each.projectId === project.id && each.task.on.type === "readiness",
      )?.task;
      if (task === undefined) {
        throw new ApiError(
          409,
          "no task of this project works on the readiness check's findings: `on: { readiness: true }`",
        );
      }
      const readiness = await readinessOf(slug);
      const missing = readiness.findings.filter(
        (finding) => !finding.ok && (keys === undefined || keys.includes(finding.key)),
      );
      const tickets: {
        finding: string;
        ticket: string | null;
        started: boolean;
        reason?: string;
      }[] = [];
      for (const finding of missing) {
        const result = await store.startTask(
          {
            orgId: project.orgId,
            projectId: project.id,
            task,
            cause: {
              key: `readiness:${finding.key}:${readiness.commit}`,
              group: `readiness:${finding.key}`,
              label: finding.title,
              about: readinessAbout(finding, slug),
            },
          },
          { type: "user", id: accountOf(request).id },
        );
        tickets.push({
          finding: finding.key,
          ticket: result.externalId ?? null,
          started: result.started,
          ...(result.started ? {} : { reason: result.reason }),
        });
      }
      await audit(pool, actorOf(request), {
        action: "project.readiness_tickets",
        subject: slug,
        details: {
          started: tickets.filter(({ started }) => started).map(({ finding }) => finding),
        },
      });
      return { tickets };
    },
  );
  // Only an administrator of the project gives back what nightmill took for its failures.
  app.post(
    "/api/v1/projects/:slug/autonomy/restore",
    { config: { role: "admin", inProject: true } },
    async (request) => {
      const { slug } = parse(Slug, request.params);
      const { orgIds } = accountOf(request);
      const { rows } = await pool.query(
        "select 1 from projects where slug = $1 and org_id = any($2)",
        [slug, orgIds],
      );
      if (rows.length === 0 || !options.isConfigured(slug))
        throw new ApiError(404, "no such project");
      if (options.restoreAutonomy === undefined || options.autonomyOf === undefined) {
        throw new ApiError(404, "not here");
      }
      if (!(await options.restoreAutonomy(slug, accountOf(request).id))) {
        throw new ApiError(409, "its autonomy is not tightened");
      }
      await audit(pool, actorOf(request), { action: "project.autonomy_restored", subject: slug });
      logger.info("autonomy restored", { project: slug });
      return { autonomy: (await options.autonomyOf(slug)) ?? null };
    },
  );
  app.get("/api/v1/costs", async (request) => {
    const { period } = parse(CostQuery, request.query);
    const { orgIds } = accountOf(request);
    const visible = visibleOf(accountOf(request));
    const shared = options.settings ? allSharedBudgets((await options.settings.load()).config) : [];
    const budgets: SharedBudgetView[] = [];
    for (const { scope, budget, projects } of shared) {
      // Only to those who may see every project it adds up.
      if (
        visible !== null &&
        (projects === null || !projects.every((slug) => visible.includes(slug)))
      )
        continue;
      const { rows } = await pool.query<{ visible: boolean }>(
        `select coalesce(bool_and(org_id = any($2)), true) as visible from projects
         where $1::text[] is null or slug = any($1)`,
        [projects, orgIds],
      );
      if (rows[0]?.visible !== true) continue;
      budgets.push({ scope, budgets: budgetStatus(budget, await spentBy(pool, projects)) });
    }
    return { costs: await readCosts(pool, orgIds, period, visible), budgets };
  });
  app.get("/api/v1/costs/export", async (request, reply) => {
    const { from, to } = parse(CostExportQuery, request.query);
    const rows = await readCostRows(
      pool,
      accountOf(request).orgIds,
      from,
      to,
      visibleOf(accountOf(request)),
    );
    const header = "day,project,stage,model,runs,input_tokens,output_tokens,cost_usd";
    const lines = rows.map((row) =>
      [
        row.day,
        row.project,
        row.stage,
        row.model,
        row.runs,
        row.inputTokens,
        row.outputTokens,
        (row.costMicroUsd / 1_000_000).toFixed(6),
      ]
        .map(csvField)
        .join(","),
    );
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="nightmill-costs-${from}-${to}.csv"`)
      .send(`${[header, ...lines].join("\r\n")}\r\n`);
  });
  app.get("/api/v1/tasks", async (request) => ({
    tasks: await readTasks(
      pool,
      accountOf(request).orgIds,
      await options.tasks(),
      visibleOf(accountOf(request)),
    ),
  }));
  app.post(
    "/api/v1/projects/:slug/tasks/:name/start",
    { config: { role: "admin", inProject: true } },
    async (request) => {
      const { slug, name } = parse(TaskParams, request.params);
      const { id, orgIds } = accountOf(request);
      const { rows } = await pool.query<{ id: string; orgId: string }>(
        `select id, org_id as "orgId" from projects where slug = $1 and org_id = any($2)`,
        [slug, orgIds],
      );
      const project = rows[0];
      const found = (await options.tasks()).find(
        ({ projectId, task }) => projectId === project?.id && task.name === name,
      );
      if (project === undefined || found === undefined) throw new ApiError(404, "no such task");
      if (found.task.on.type === "pull-request") {
        throw new ApiError(409, "this task needs a pull request to work on; it starts by itself");
      }
      if (found.task.on.type === "alert") {
        throw new ApiError(409, "this task needs an alert to work on; it starts when one comes");
      }
      if (found.task.on.type === "readiness") {
        throw new ApiError(
          409,
          "this task works on the readiness check's findings: make tickets of them",
        );
      }
      if (found.task.on.type === "follow-ups") {
        throw new ApiError(
          409,
          "this task works on follow-ups that agents propose: start one of those",
        );
      }
      const result = await store.startTask(
        { orgId: project.orgId, projectId: project.id, task: found.task },
        { type: "user", id },
      );
      if (!result.started) throw new ApiError(409, `not started: ${result.reason}`);
      return readTicket(pool, orgIds, result.ticketId);
    },
  );
  // How the projects deliver, week by week: for all of them, each group and each project.
  app.get("/api/v1/delivery", async (request): Promise<DeliveryView> => {
    const { weeks } = parse(DeliveryQuery, request.query);
    const { orgIds } = accountOf(request);
    const visible = visibleOf(accountOf(request));
    const { rows } = await pool.query<{ slug: string }>(
      "select slug from projects where org_id = any($1) and ($2::text[] is null or slug = any($2)) order by slug",
      [orgIds, visible],
    );
    const slugs = rows.map(({ slug }) => slug);
    const groups = options.settings
      ? Object.entries((await options.settings.load()).config.policies.groups)
          .map(([name, group]) => ({
            name,
            projects: group.projects.filter((slug) => slugs.includes(slug)),
          }))
          .filter(({ projects }) => projects.length > 0)
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
    const scopes: DeliveryView["scopes"] = [
      {
        kind: "all",
        name: visible === null ? "all projects" : "your projects",
        weeks: await readDelivery(pool, orgIds, visible, weeks),
      },
    ];
    for (const group of groups) {
      scopes.push({
        kind: "group",
        name: group.name,
        weeks: await readDelivery(pool, orgIds, group.projects, weeks),
      });
    }
    for (const slug of slugs) {
      scopes.push({
        kind: "project",
        name: slug,
        weeks: await readDelivery(pool, orgIds, [slug], weeks),
      });
    }
    return { scopes };
  });
  app.get("/api/v1/quality", async (request) => {
    const { orgIds } = accountOf(request);
    const visible = visibleOf(accountOf(request));
    const [quality, evals] = await Promise.all([
      readQuality(pool, orgIds),
      readEvals(pool, { orgIds }),
    ]);
    const shown = ({ project }: { project: string }) =>
      visible === null || visible.includes(project);
    return { quality: quality.filter(shown), evals: evals.filter(shown) };
  });
  // Repeating runs costs money.
  app.post(
    "/api/v1/projects/:slug/evals",
    { config: { role: "admin", inProject: true } },
    async (request) => {
      const { slug } = parse(Slug, request.params);
      const body = parse(EvalBody, request.body);
      const { id, orgIds } = accountOf(request);
      const { rows } = await pool.query<{ id: string }>(
        "select id from projects where slug = $1 and org_id = any($2)",
        [slug, orgIds],
      );
      const project = rows[0];
      if (project === undefined || !options.isConfigured(slug)) {
        throw new ApiError(404, "no such project");
      }
      try {
        const started = await options.startEval(project.id, body, id);
        const [result] = await readEvals(pool, { orgIds, id: started.eval });
        return result;
      } catch (error) {
        if (error instanceof EvalRefusedError) throw new ApiError(409, error.message);
        throw error;
      }
    },
  );
  const settings = options.settings;
  if (settings !== undefined) {
    app.get("/api/v1/settings", { config: { role: "admin" } }, async () => {
      const { config, version, locked, fromFile, sources, stored, ignored } = await settings.load();
      const current = Object.fromEntries(SETTINGS_KEYS.map((key) => [key, config[key]]));
      return { version, locked, fromFile, sources, settings: current, stored, ignored };
    });
    app.get(
      "/api/v1/settings/versions",
      { config: { role: "admin" } },
      async (): Promise<{ versions: SettingsVersionView[] }> => ({
        versions: (await settings.history()).map(
          ({ version, authorName, comment, createdAt, document }) => ({
            version,
            author: authorName,
            comment,
            createdAt: createdAt.toISOString(),
            settings: document,
          }),
        ),
      }),
    );
    app.put("/api/v1/settings", { config: { role: "admin" } }, async (request) => {
      const change = parse(SettingsChange, request.body);
      const { id, email } = accountOf(request);
      try {
        const version = await settings.write({
          base: change.base,
          document: change.settings,
          author: { id, name: email },
          comment: change.comment,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });
  }

  // What models cost: the list prices, the default, and what administrators set.
  if (settings !== undefined) {
    app.get("/api/v1/prices", async (request): Promise<PricesView> => {
      const current = await settings.load();
      const set = current.config.prices;
      const { orgIds } = accountOf(request);
      const used = new Map<string, { projects: string[]; runs: number }>();
      const entry = (model: string) => {
        const found = used.get(model) ?? { projects: [], runs: 0 };
        used.set(model, found);
        return found;
      };
      for (const { orgId, slug, models } of (await options.models?.()) ?? []) {
        if (!orgIds.includes(orgId)) continue;
        for (const model of models) entry(model).projects.push(slug);
      }
      const { rows } = await pool.query<{ model: string; runs: number }>(
        `select model, count(*)::int as runs from runs
          where org_id = any($1) and model is not null and created_at > now() - interval '90 days'
          group by model`,
        [orgIds],
      );
      for (const { model, runs } of rows) entry(model).runs += runs;
      const fallback = defaultPriceOf(set);
      return {
        set,
        list: Object.entries(LIST_PRICES).map(([model, price]) => ({ model, ...price })),
        default: { ...fallback.price, source: fallback.from },
        used: [...used]
          .map(([model, { projects, runs }]) => ({
            model,
            projects: projects.sort(),
            runs,
            ...priceOf(set, model),
          }))
          .sort((a, b) => a.model.localeCompare(b.model)),
        changeable: !current.locked && current.sources.prices !== "file",
      };
    });
    app.put("/api/v1/roles", { config: { role: "admin" } }, async (request) => {
      const { roles } = parse(RolesChange, request.body);
      const current = await settings.load();
      if (current.locked || current.sources.roles === "file") {
        throw new ApiError(409, "nightmill.yaml sets `roles`: change them there");
      }
      const removed = Object.keys(accounts.roles.roles).filter(
        (name) => !Object.hasOwn(BUILT_IN_ROLES, name) && !Object.hasOwn(roles, name),
      );
      const held = await peopleWithRoles();
      const inUse = removed.filter((name) => (held.get(name) ?? 0) > 0);
      if (inUse.length > 0) {
        throw new ApiError(
          409,
          `people have ${inUse.join(", ")}: give them another role first, or keep it`,
        );
      }
      // Someone must still be able to change everything, also roles.
      const admins = new RoleCatalog(roles).adminRoles();
      if (!admins.some((name) => (held.get(name) ?? 0) > 0)) {
        throw new ApiError(409, "nobody would be an administrator any more");
      }
      const latest = await settings.latest();
      const document = latest?.document ?? {};
      const { id, email } = accountOf(request);
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document: { ...document, roles },
          author: { id, name: email },
          comment: `roles: ${Object.values(roles)
            .map((role) => role.title)
            .join(", ")}`,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });
    // The company's coding agents: which runtime, its limits, and who uses it.
    const agentsWritable = async () => {
      const current = await settings.load();
      if (current.locked || current.sources.agents === "file") {
        throw new ApiError(409, "nightmill.yaml sets `agents`: change them there");
      }
      const latest = await settings.latest();
      return { current, latest, document: latest?.document ?? {} };
    };
    const writeAgents = async (
      request: FastifyRequest,
      write: Awaited<ReturnType<typeof agentsWritable>>,
      agents: Record<string, unknown>,
      comment: string,
    ) => {
      const { id, email } = accountOf(request);
      try {
        const version = await settings.write({
          base: write.latest?.version ?? 0,
          document: { ...write.document, agents },
          author: { id, name: email },
          comment,
        });
        return { version, restart: true };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    };
    const refuseAgent = (error: unknown): never => {
      if (!(error instanceof AgentSettingsError)) throw error;
      throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
    };
    app.get("/api/v1/agents", { config: { role: "admin" } }, async (): Promise<AgentsView> => {
      const current = await settings.load();
      return {
        agents: agentsView(current.config, (await options.agentsInUse?.()) ?? []),
        plugins: [...AGENT_KINDS],
        missingImages: missingImages(),
        versions: { ...AGENT_VERSIONS },
        changeable: !current.locked && current.sources.agents !== "file",
        source: current.sources.agents,
      };
    });
    app.put("/api/v1/agents/:name", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(AgentName, request.params);
      const change = parse(AgentChange, request.body);
      const write = await agentsWritable();
      // As stored, or as the defaults give them if none are stored yet.
      const stored = write.document.agents ?? write.current.config.agents;
      let agents: Record<string, unknown> = {};
      try {
        agents = changeAgent(stored, name, change);
      } catch (error) {
        refuseAgent(error);
      }
      const added = !Object.hasOwn(write.current.config.agents, name);
      return writeAgents(request, write, agents, `agents: ${name} ${added ? "added" : "changed"}`);
    });
    app.delete("/api/v1/agents/:name", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(AgentName, request.params);
      const write = await agentsWritable();
      const used = (await options.agentsInUse?.()) ?? [];
      const assess = (write.current.config.risk as { assess?: unknown } | undefined)?.assess;
      let agents: Record<string, unknown> = {};
      try {
        agents = removeAgent(write.document.agents ?? write.current.config.agents, name, {
          projects: used.filter((each) => each.agents.includes(name)).map((each) => each.slug),
          companyRisk:
            typeof assess === "object" && assess !== null && "agent" in assess
              ? assess.agent === name
              : false,
        });
      } catch (error) {
        refuseAgent(error);
      }
      return writeAgents(request, write, agents, `agents: ${name} removed`);
    });
    // Logins to private image registries, sealed in the browser for the runner.
    const registriesWritable = async () => {
      const current = await settings.load();
      if (current.locked || current.sources.imageRegistries === "file") {
        throw new ApiError(409, "nightmill.yaml sets `imageRegistries`: change them there");
      }
      const latest = await settings.latest();
      return { current, latest, document: latest?.document ?? {} };
    };
    const writeRegistries = async (
      request: FastifyRequest,
      write: Awaited<ReturnType<typeof registriesWritable>>,
      imageRegistries: Record<string, unknown>,
      comment: string,
    ) => {
      const { id, email } = accountOf(request);
      try {
        const version = await settings.write({
          base: write.latest?.version ?? 0,
          document: { ...write.document, imageRegistries },
          author: { id, name: email },
          comment,
        });
        return { version, restart: true };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    };
    app.get(
      "/api/v1/registries",
      { config: { role: "admin" } },
      async (): Promise<RegistriesView> => {
        const current = await settings.load();
        const agents = current.config.agents;
        // Package registries are the egress proxy's: without it, the page says so.
        let packages: RegistriesView["packages"] = null;
        let packageProblem: string | undefined;
        if (options.modelAccess !== undefined) {
          try {
            const status = await options.modelAccess.status();
            const { policies, projects } = current.config;
            const web = status.webRegistries ?? {};
            packages = {
              sealingKey: status.sealingKey ?? null,
              changeable: status.webRegistries !== undefined,
              registries: (status.registries ?? []).map((name) => ({
                name,
                source: Object.hasOwn(web, name) ? ("web" as const) : ("file" as const),
                ...(Object.hasOwn(web, name) && {
                  url: String(web[name]?.url ?? ""),
                  credential: (web[name]?.credential ?? "none") as PackageCredential,
                }),
                // Who may read it: the policies for every project, groups, projects.
                grantedTo: [
                  ...(policies.registries.includes(name) ? ["every project"] : []),
                  ...Object.entries(policies.groups)
                    .filter(([, group]) => group.registries.includes(name))
                    .map(([group]) => `group ${group}`),
                  ...projects
                    .filter((project) => project.registries.includes(name))
                    .map((project) => project.slug),
                ],
              })),
            };
          } catch (error) {
            packageProblem =
              error instanceof ModelAccessError
                ? error.message
                : "the egress proxy cannot be reached: see the runner's log";
          }
        }
        return {
          ...(packageProblem !== undefined && { packageProblem }),
          packages,
          images: Object.entries(current.config.imageRegistries).map(([registry, login]) => ({
            registry,
            username: login.username,
            // The custom agents whose image comes from there.
            agents: Object.entries(agents)
              .filter(([, agent]) => {
                const image = (agent.with as { image?: unknown }).image;
                return typeof image === "string" && imageRegistry(image) === registry;
              })
              .map(([name]) => name),
          })),
          sealingKey: options.registrySealingKey ?? null,
          changeable: !current.locked && current.sources.imageRegistries !== "file",
          source: current.sources.imageRegistries,
        };
      },
    );
    app.put(
      "/api/v1/registries/images/:registry",
      { config: { role: "admin" } },
      async (request) => {
        const { registry } = parse(ImageRegistryParams, request.params);
        const login = parse(ImageRegistryChange, request.body);
        if (options.registrySealingKey === undefined) {
          throw new ApiError(409, "the runner has no sealing key: run ./setup.sh again");
        }
        const write = await registriesWritable();
        const stored = (write.document.imageRegistries ??
          write.current.config.imageRegistries) as Record<string, unknown>;
        const added = !Object.hasOwn(stored, registry);
        return writeRegistries(
          request,
          write,
          { ...stored, [registry]: login },
          `image registries: ${registry} ${added ? "added" : "changed"}, as ${login.username}`,
        );
      },
    );
    app.delete(
      "/api/v1/registries/images/:registry",
      { config: { role: "admin" } },
      async (request) => {
        const { registry } = parse(ImageRegistryParams, request.params);
        const write = await registriesWritable();
        const stored = {
          ...((write.document.imageRegistries ?? write.current.config.imageRegistries) as Record<
            string,
            unknown
          >),
        };
        if (!Object.hasOwn(stored, registry)) {
          throw new ApiError(404, `no login for ${registry}`);
        }
        delete stored[registry];
        return writeRegistries(request, write, stored, `image registries: ${registry} removed`);
      },
    );
    const registryProblem = (error: unknown): never => {
      if (error instanceof ModelAccessError) throw new ApiError(error.status, error.message);
      logger.warn("the egress proxy cannot be reached", { reason: (error as Error).message });
      throw new ApiError(502, "the egress proxy cannot be reached: see the runner's log");
    };
    app.put(
      "/api/v1/registries/packages/:name",
      { config: { role: "admin" } },
      async (request, reply) => {
        const { name } = parse(ProviderName, request.params);
        const registry = parse(PackageRegistryChange, request.body);
        const set = options.modelAccess?.setRegistry;
        if (set === undefined) {
          throw new ApiError(409, "the egress proxy takes its package registries from its file");
        }
        try {
          await set.call(options.modelAccess, name, registry);
        } catch (error) {
          registryProblem(error);
        }
        // Where it goes is part of the record: its credential follows its address.
        await audit(pool, actorOf(request), {
          action: "package_registry.set",
          subject: name,
          details: { url: registry.url, credential: registry.credential },
        });
        return reply.code(204).send();
      },
    );
    app.delete(
      "/api/v1/registries/packages/:name",
      { config: { role: "admin" } },
      async (request, reply) => {
        const { name } = parse(ProviderName, request.params);
        const remove = options.modelAccess?.removeRegistry;
        if (remove === undefined) {
          throw new ApiError(409, "the egress proxy takes its package registries from its file");
        }
        try {
          await remove.call(options.modelAccess, name);
        } catch (error) {
          registryProblem(error);
        }
        await audit(pool, actorOf(request), { action: "package_registry.remove", subject: name });
        return reply.code(204).send();
      },
    );
    app.put("/api/v1/prices", { config: { role: "admin" } }, async (request) => {
      const { model, price } = parse(PriceChange, request.body);
      const current = await settings.load();
      if (current.locked || current.sources.prices === "file") {
        throw new ApiError(409, "nightmill.yaml sets `prices`: change them there");
      }
      const latest = await settings.latest();
      const document = latest?.document ?? {};
      const stored = objectOfSettings(document.prices);
      if (price === null) delete stored[model];
      else
        stored[model] = Object.fromEntries(
          Object.entries(price).filter(([, v]) => v !== undefined),
        );
      const { id, email } = accountOf(request);
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document: { ...document, prices: stored },
          author: { id, name: email },
          comment:
            price === null
              ? `prices: ${model} as listed`
              : `prices: ${model} ${price.input} in, ${price.output} out per million tokens`,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });
  }

  const secrets = options.secrets;
  if (secrets !== undefined) {
    const refuse = (error: unknown): never => {
      if (!(error instanceof SecretStoreError)) throw error;
      throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
    };
    // Never the values: only which secrets there are, and who set them when.
    app.get("/api/v1/secrets", { config: { role: "admin" } }, async () => {
      const stored = await secrets.store.list();
      return {
        available: secrets.store.available,
        vault: secrets.vault === true,
        secrets: await Promise.all(
          stored.map(async ({ name, updatedAt, updatedBy }) => ({
            name,
            updatedAt: updatedAt.toISOString(),
            updatedBy,
            file: await secrets.isFile(name),
          })),
        ),
        // What the configuration uses, and whether it is there: never the value.
        needed: await Promise.all(
          (secrets.needed?.() ?? []).map(async (each) => ({
            ...each,
            stored: stored.some(({ name }) => name === each.name),
            file: await secrets.isFile(each.name),
          })),
        ),
      };
    });
    // Whether one is there, stored or as a file, such as a tracker's token a form asks for.
    app.get("/api/v1/secrets/:name", { config: { role: "admin" } }, async (request) => {
      const { name } = parse(SecretName, request.params);
      if (!/^[a-z0-9_]+$/.test(name)) throw new ApiError(400, "invalid secret name");
      const stored = (await secrets.store.list()).find((each) => each.name === name);
      return {
        name,
        /** Whether nightmill can store secrets: it has their key. */
        available: secrets.store.available,
        stored: stored !== undefined,
        file: await secrets.isFile(name),
        updatedAt: stored?.updatedAt.toISOString() ?? null,
      };
    });
    app.put("/api/v1/secrets/:name", { config: { role: "admin" } }, async (request, reply) => {
      const { name } = parse(SecretName, request.params);
      const { value } = parse(SecretValue, request.body);
      const { id, email } = accountOf(request);
      try {
        await secrets.store.set(name, value, { id, name: email });
      } catch (error) {
        refuse(error);
      }
      logger.info("secret set", { name, userId: id });
      return reply.code(204).send();
    });
    app.delete("/api/v1/secrets/:name", { config: { role: "admin" } }, async (request, reply) => {
      const { name } = parse(SecretName, request.params);
      if (!(await secrets.store.remove(name, actorOf(request)))) {
        throw new ApiError(404, "no such secret");
      }
      logger.info("secret removed", { name, userId: accountOf(request).id });
      return reply.code(204).send();
    });
  }

  if (settings !== undefined && secrets !== undefined) {
    // Creating the GitHub App with one click. The browser comes back from GitHub,
    // where the strict session cookie is not sent: the `state` says who started it.
    const started = new Map<
      string,
      {
        userId: string;
        email: string;
        host: string;
        apiUrl: string;
        until: number;
        returnTo: "/setup" | "/welcome";
      }
    >();
    app.post("/api/v1/setup/github", { config: { role: "admin" } }, async (request) => {
      const { organization, host, returnTo } = parse(GitHubAppStart, request.body);
      const current = await settings.load();
      if (current.locked || current.sources.scm === "file") {
        throw new ApiError(
          409,
          "nightmill.yaml sets `scm`: create the app by hand and add it there",
        );
      }
      if (!secrets.store.available) {
        throw new ApiError(409, "secrets cannot be stored without secrets_key: run ./setup.sh");
      }
      if (await secrets.isFile("github_private_key")) {
        throw new ApiError(
          409,
          "the file github_private_key exists and would win over the new key",
        );
      }
      const now = Date.now();
      for (const [key, entry] of started) if (entry.until < now) started.delete(key);
      const state = randomBytes(24).toString("base64url");
      const { id, email } = accountOf(request);
      const apiUrl = host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
      // GitHub takes the code back after an hour.
      started.set(state, { userId: id, email, host, apiUrl, until: now + 3600 * 1000, returnTo });
      const name = `nightmill-${randomBytes(3).toString("hex")}`;
      return {
        action: newAppUrl({ host, ...(organization ? { organization } : {}), state }),
        manifest: JSON.stringify(appManifest({ publicUrl: options.publicUrl, name, returnTo })),
      };
    });
    // Sign-in through OpenID Connect. Password login stays, for the day the provider is down.
    const checkOidc =
      options.checkOidc ??
      ((oidcSettings: OidcSettings) =>
        new Oidc({
          settings: oidcSettings,
          secret: undefined,
          redirectUri: new URL(OIDC_CALLBACK, options.publicUrl).href,
          logger,
        }).check());
    app.put("/api/v1/setup/login", { config: { role: "admin" } }, async (request) => {
      const body = parse(LoginSetup, request.body);
      const current = await settings.load();
      if (current.locked || current.sources.login === "file") {
        throw new ApiError(409, "nightmill.yaml sets `login`: change it there");
      }
      const oidcSettings = parse(OidcConfig, body.oidc);
      const secretName = "oidc_client_secret";
      if (!oidcSettings.publicClient) {
        if (body.clientSecret !== undefined) {
          if (!secrets.store.available) {
            throw new ApiError(409, "secrets cannot be stored without secrets_key: run ./setup.sh");
          }
          if (await secrets.isFile(secretName)) {
            throw new ApiError(409, `the file ${secretName} exists and would win over this secret`);
          }
        } else if (!(await secrets.isFile(secretName)) && !(await secrets.store.get(secretName))) {
          throw new ApiError(400, "enter the client secret");
        }
      }
      try {
        await checkOidc(oidcSettings);
      } catch (error) {
        if (!(error instanceof LoginError)) throw error;
        throw new ApiError(400, error.message);
      }
      const author = { id: accountOf(request).id, name: accountOf(request).email };
      if (!oidcSettings.publicClient && body.clientSecret !== undefined) {
        await secrets.store.set(secretName, body.clientSecret, author);
      }
      const latest = await settings.latest();
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document: { ...(latest?.document ?? {}), login: { oidc: body.oidc } },
          author,
          comment: `sign-in through ${oidcSettings.name}`,
        });
        logger.info("sign-in set up", { issuer: oidcSettings.issuer, userId: author.id });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });

    /**
     * The secrets of a kind of storage, as given, or those stored as
     * `<prefix><kind>_<name>` if none is: every one of the kind, or none of them.
     */
    const storageCredentials = async (
      kind: CopyKind,
      body: z.infer<typeof CopiesSetup>,
      prefix: string,
    ): Promise<{ credentials: Record<string, Secret>; given: boolean }> => {
      const fields = Object.entries(COPY_FIELDS[kind]) as [string, keyof typeof body][];
      const given = fields.filter(([, field]) => body[field] !== undefined);
      const credentials: Record<string, Secret> = {};
      if (given.length > 0) {
        if (given.length !== fields.length) {
          throw new ApiError(400, "enter both the access key ID and the secret access key");
        }
        for (const [name] of fields) {
          if (await secrets.isFile(`${prefix}${kind}_${name}`)) {
            throw new ApiError(
              409,
              `the file ${prefix}${kind}_${name} exists and would win over this secret`,
            );
          }
        }
        for (const [name, field] of fields) {
          const value = String(body[field]);
          credentials[name] = new Secret(name === "sas_token" ? value.replace(/^\?/, "") : value);
        }
        return { credentials, given: true };
      }
      for (const [name] of fields) {
        const stored = await secrets.read?.(`${prefix}${kind}_${name}`);
        if (stored === undefined) throw new ApiError(400, COPY_MISSING[kind]);
        credentials[name] = stored;
      }
      return { credentials, given: false };
    };
    /** Stores the secrets of `kind`, if given, and removes those of the other kinds. */
    const storeCredentials = async (
      kind: CopyKind | undefined,
      credentials: Record<string, Secret> | undefined,
      prefix: string,
      author: { id: string; name: string },
    ) => {
      for (const [name, secret] of Object.entries(credentials ?? {})) {
        await secrets.store.set(`${prefix}${kind}_${name}`, secret.reveal(), author);
      }
      // The secrets of another kind of storage are of no use any more.
      for (const other of COPY_KINDS) {
        if (other === kind) continue;
        for (const name of COPY_SECRETS[other])
          await secrets.store.remove(`${prefix}${other}_${name}`, author);
      }
    };

    // Where test recordings are kept, and how long.
    const recordingsChangeable = async () => {
      const current = await settings.load();
      if (current.locked || current.sources.recordings === "file") {
        throw new ApiError(409, "nightmill.yaml sets `recordings`: change it there");
      }
    };
    app.put("/api/v1/setup/recordings", { config: { role: "admin" } }, async (request) => {
      const body = parse(RecordingsSetup, request.body);
      await recordingsChangeable();
      const kinds = COPY_KINDS.filter((each) => body[each] !== undefined);
      if (kinds.length > 1) throw new ApiError(400, "set at most one of s3, azure or webdav");
      const kind = kinds[0];
      const recordings = parse(InstanceRecordings, {
        keepDays: body.keepDays,
        ...(kind && { [kind]: body[kind] }),
      });
      const author = { id: accountOf(request).id, name: accountOf(request).email };
      let credentials: Record<string, Secret> | undefined;
      if (kind !== undefined) {
        if (!secrets.store.available) {
          throw new ApiError(
            409,
            "the storage's secrets are encrypted with secrets_key, which is missing: run ./setup.sh",
          );
        }
        const { keepDays: _, ...rest } = body;
        const found = await storageCredentials(kind, rest, "recordings_");
        try {
          await checkCopies(recordings, found.credentials);
        } catch (error) {
          if (!(error instanceof S3Error)) throw error;
          throw new ApiError(400, `recordings cannot be written there: ${error.message}`);
        }
        if (found.given) credentials = found.credentials;
      }
      if (secrets.store.available) {
        await storeCredentials(kind, credentials, "recordings_", author);
      }
      const latest = await settings.latest();
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document: {
            ...(latest?.document ?? {}),
            recordings: { keepDays: recordings.keepDays, ...(kind && { [kind]: body[kind] }) },
          },
          author,
          comment: kind
            ? `recordings in ${copyWhere(recordings)}, for ${recordings.keepDays} days`
            : `recordings on this server, for ${recordings.keepDays} days`,
        });
        logger.info("recordings set up", {
          where: kind ? copyWhere(recordings) : "git copies",
          keepDays: recordings.keepDays,
          userId: author.id,
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });

    // Copies of the backups in S3-compatible storage.
    const copiesChangeable = async () => {
      const current = await settings.load();
      if (current.locked || current.sources.backups === "file") {
        throw new ApiError(409, "nightmill.yaml sets `backups`: change it there");
      }
    };
    const checkCopies =
      options.checkCopies ??
      ((copies: StorageSettings, given: Record<string, Secret>) =>
        copyTarget(copies, given).check());
    app.put("/api/v1/setup/backups/copies", { config: { role: "admin" } }, async (request) => {
      const body = parse(CopiesSetup, request.body);
      await copiesChangeable();
      if (!secrets.store.available) {
        throw new ApiError(
          409,
          "copies are encrypted with secrets_key, which is missing: run ./setup.sh",
        );
      }
      const kinds = COPY_KINDS.filter((each) => body[each] !== undefined);
      if (kinds.length !== 1) throw new ApiError(400, "set one of s3, azure or webdav");
      const kind = kinds[0] as CopyKind;
      const copies = parse(InstanceCopies, { [kind]: body[kind], keep: body.keep });
      const { credentials, given } = await storageCredentials(kind, body, "");
      try {
        await checkCopies(copies, credentials);
      } catch (error) {
        if (!(error instanceof S3Error)) throw error;
        throw new ApiError(400, `copies cannot be written there: ${error.message}`);
      }
      const author = { id: accountOf(request).id, name: accountOf(request).email };
      await storeCredentials(kind, given ? credentials : undefined, "", author);
      const latest = await settings.latest();
      const stored = {
        [kind]: body[kind],
        ...(body.keep === undefined ? {} : { keep: body.keep }),
      };
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document: { ...(latest?.document ?? {}), backups: { copies: stored } },
          author,
          comment: `copies of the backups to ${copyWhere(copies)}`,
        });
        logger.info("copies of the backups set up", {
          kind,
          where: copyWhere(copies),
          userId: author.id,
          ...(copies.s3 && { bucket: copies.s3.bucket }),
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });
    app.delete("/api/v1/setup/backups/copies", { config: { role: "admin" } }, async (request) => {
      await copiesChangeable();
      const latest = await settings.latest();
      const { backups: _, ...document } = latest?.document ?? {};
      const author = { id: accountOf(request).id, name: accountOf(request).email };
      for (const kind of COPY_KINDS) {
        for (const name of COPY_SECRETS[kind])
          await secrets.store.remove(`${kind}_${name}`, author);
      }
      try {
        const version = await settings.write({
          base: latest?.version ?? 0,
          document,
          author,
          comment: "no more copies of the backups",
        });
        return { version };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
    });

    app.get(
      "/api/v1/setup/github/callback",
      { config: { public: true } },
      async (request, reply) => {
        const query = parse(GitHubAppReturn, request.query);
        const flow = started.get(query.state);
        started.delete(query.state);
        if (flow === undefined || flow.until < Date.now()) {
          logger.warn("GitHub App: unknown or old state");
          return reply.redirect("/setup?github=expired", 303);
        }
        try {
          const created = await (options.convertManifest ?? convertManifest)({
            apiUrl: flow.apiUrl,
            code: query.code,
          });
          const author = { id: flow.userId, name: flow.email };
          await secrets.store.set("github_private_key", created.pem, author);
          if (created.webhookSecret !== undefined) {
            await secrets.store.set("github_webhook_secret", created.webhookSecret, author);
          }
          const latest = await settings.latest();
          const stored = { ...(latest?.document ?? {}) };
          const scm = { ...((stored.scm as Record<string, unknown> | undefined) ?? {}) };
          scm.github = {
            appId: String(created.id),
            ...(flow.host === "github.com" ? {} : { host: flow.host, apiUrl: flow.apiUrl }),
          };
          await settings.write({
            base: latest?.version ?? 0,
            document: { ...stored, scm },
            author,
            comment: `GitHub App ${created.slug} created`,
          });
          logger.info("GitHub App created", { app: created.slug, userId: flow.userId });
          return reply.redirect(`${created.htmlUrl}/installations/new`, 303);
        } catch (error) {
          logger.warn("GitHub App not set up", { reason: (error as Error).message });
          return reply.redirect(`${flow.returnTo}?github=failed`, 303);
        }
      },
    );
  }

  const projectSetup = options.projectSetup;
  if (projectSetup !== undefined) {
    // Asking the code host can fail for reasons of its own; those are said, not hidden.
    const hostProblem = (error: unknown): never => {
      if (error instanceof ProjectSetupError) {
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
      if (error instanceof ApiError) throw error;
      if (error instanceof SettingsError) {
        throw new ApiError(error.code === "invalid" ? 400 : 409, error.message);
      }
      logger.warn("project setup failed", { reason: (error as Error).message });
      throw new ApiError(502, `the code host: ${(error as Error).message}`);
    };
    app.get("/api/v1/setup/repositories", { config: { role: "admin" } }, async () => {
      try {
        return { repositories: await projectSetup.repositories() };
      } catch (error) {
        return hostProblem(error);
      }
    });
    app.get("/api/v1/setup/projects", { config: { role: "admin" } }, async () =>
      projectSetup.overview(),
    );
    app.put("/api/v1/setup/projects/:slug", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(Slug, request.params);
      const change = parse(ProjectChange, request.body);
      const { id, email } = accountOf(request);
      try {
        await projectSetup.update(slug, change, { id, name: email });
        return { restart: true };
      } catch (error) {
        return hostProblem(error);
      }
    });
    app.delete("/api/v1/setup/projects/:slug", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(Slug, request.params);
      // An agent at work would be cut off: it finishes, or is cancelled, first.
      const { rows } = await pool.query<{ running: number }>(
        `select count(*)::int as running from tickets t join projects p on p.id = t.project_id
          where p.slug = $1 and p.org_id = any($2) and t.status = 'running' and t.replay is null`,
        [slug, accountOf(request).orgIds],
      );
      const running = rows[0]?.running ?? 0;
      if (running > 0) {
        throw new ApiError(
          409,
          `nightmill is working on ${running} ${running === 1 ? "ticket" : "tickets"} of ${slug}: wait until ${running === 1 ? "it is" : "they are"} waiting or done, or cancel ${running === 1 ? "it" : "them"}`,
        );
      }
      const { id, email } = accountOf(request);
      try {
        await projectSetup.remove(slug, { id, name: email });
        return { restart: true };
      } catch (error) {
        return hostProblem(error);
      }
    });
    app.get("/api/v1/setup/projects/:slug/flow", { config: { role: "admin" } }, async (request) => {
      const { slug } = parse(Slug, request.params);
      try {
        return await projectSetup.ownFlow(slug);
      } catch (error) {
        return hostProblem(error);
      }
    });
    app.post(
      "/api/v1/setup/projects/:slug/factory",
      { config: { role: "admin" } },
      async (request) => {
        const { slug } = parse(Slug, request.params);
        const change = parse(FactoryChange, request.body);
        const { id, email } = accountOf(request);
        try {
          return await projectSetup.proposeFactory(slug, change, { id, name: email });
        } catch (error) {
          return hostProblem(error);
        }
      },
    );
    app.post("/api/v1/projects", { config: { role: "admin" } }, async (request) => {
      const input = parse(NewProject, request.body);
      const { id, email } = accountOf(request);
      try {
        return await projectSetup.create(input, { id, name: email });
      } catch (error) {
        return hostProblem(error);
      }
    });
  }

  const modelAccess = options.modelAccess;
  if (modelAccess !== undefined) {
    // The browser seals the credential for the egress proxy; the server never sees it.
    const unreachable = (error: unknown): never => {
      if (error instanceof ModelAccessError) {
        throw new ApiError(error.status, error.message);
      }
      logger.warn("the egress proxy cannot be reached", { reason: (error as Error).message });
      throw new ApiError(502, "the egress proxy cannot be reached: see the runner's log");
    };
    app.get("/api/v1/setup/model", { config: { role: "admin" } }, async () => {
      try {
        return await modelAccess.status();
      } catch (error) {
        return unreachable(error);
      }
    });
    app.put("/api/v1/setup/model/:name", { config: { role: "admin" } }, async (request, reply) => {
      const { name } = parse(CredentialName, request.params);
      const { sealed } = parse(SealedCredential, request.body);
      try {
        await modelAccess.set(name, sealed);
      } catch (error) {
        return unreachable(error);
      }
      // Only that it was set: what it is, only the egress proxy can read.
      await audit(pool, actorOf(request), { action: "model_credential.set", subject: name });
      logger.info("model credential set", { name, userId: accountOf(request).id });
      return reply.code(204).send();
    });
    const listModels = modelAccess.models;
    if (listModels !== undefined) {
      // To choose models instead of typing them; only names, so for administrators like the rest here.
      app.get(
        "/api/v1/setup/model/providers/:name/models",
        { config: { role: "admin" } },
        async (request) => {
          const { name } = parse(ProviderName, request.params);
          try {
            return { models: await listModels.call(modelAccess, name) };
          } catch (error) {
            return unreachable(error);
          }
        },
      );
    }
    const { setProvider, removeProvider } = modelAccess;
    if (setProvider !== undefined && removeProvider !== undefined) {
      app.put(
        "/api/v1/setup/model/providers/:name",
        { config: { role: "admin" } },
        async (request, reply) => {
          const { name } = parse(ProviderName, request.params);
          const provider = parse(ProviderInput, request.body);
          try {
            await setProvider.call(modelAccess, name, provider);
          } catch (error) {
            return unreachable(error);
          }
          // Where it goes is part of the record: a key follows its address.
          await audit(pool, actorOf(request), {
            action: "model_provider.set",
            subject: name,
            details: provider,
          });
          logger.info("model provider set up", { name, kind: provider.kind });
          return reply.code(204).send();
        },
      );
      app.delete(
        "/api/v1/setup/model/providers/:name",
        { config: { role: "admin" } },
        async (request, reply) => {
          const { name } = parse(ProviderName, request.params);
          try {
            await removeProvider.call(modelAccess, name);
          } catch (error) {
            return unreachable(error);
          }
          await audit(pool, actorOf(request), { action: "model_provider.remove", subject: name });
          logger.info("model provider removed", { name });
          return reply.code(204).send();
        },
      );
    }
  }

  app.get("/api/v1/tickets", async (request) => {
    const account = accountOf(request);
    const read = await readTickets(
      pool,
      account.orgIds,
      parse(TicketQuery, request.query),
      visibleOf(account),
    );
    // The inbox shows what one may do: for waiting tickets only, which are few.
    const tickets = await Promise.all(
      read.tickets.map(async (ticket: TicketView) =>
        ticket.status === "waiting" && options.isConfigured(ticket.project)
          ? { ...ticket, may: await mayView(account, ticket).catch(() => NOTHING_MAY) }
          : ticket,
      ),
    );
    return { ...read, tickets };
  });

  const ticketOf = async (request: FastifyRequest) => {
    const { id } = parse(Id, request.params);
    const account = accountOf(request);
    const ticket = await readTicket(pool, account.orgIds, id, visibleOf(account));
    if (ticket === undefined) throw new ApiError(404, "no such ticket");
    return ticket;
  };
  const NOTHING_MAY = { decide: false, answer: false } as const;
  /** What the account may do with the ticket now, as the decision and the answers check it. */
  const mayView = async (account: Account, ticket: { id: string; project: string }) => {
    const [config, state] = await Promise.all([store.config(ticket.id), store.state(ticket.id)]);
    const allowed = (what: "decide" | "answer") => {
      if (!includesRole(roleIn(account, ticket.project), "reviewer")) return false;
      try {
        mayDecide(config, state, state.stage ?? "", { account, project: ticket.project, what });
        return true;
      } catch {
        return false;
      }
    };
    return {
      // Ready to merge, it can still be sent back: only approving it is left to the repository.
      decide:
        (state.phase === "gate" || state.phase === "manual" || state.phase === "merge") &&
        allowed("decide"),
      answer: state.phase === "question" && allowed("answer"),
    };
  };
  /** With its pipeline, for the ticket's page. */
  const ticketView = async (request: FastifyRequest): Promise<TicketDetailView> => {
    const ticket = await ticketOf(request);
    const failure = await readFailure(pool, ticket.id);
    if (!options.isConfigured(ticket.project)) return { ...ticket, failure, pipeline: null };
    const stages = await store.pipeline(ticket.id).catch(() => undefined);
    const config = await store.config(ticket.id).catch(() => undefined);
    const state = await store.state(ticket.id).catch(() => undefined);
    const skipped = state?.skipped ?? {};
    // Stages side by side run at once: each has its own progress.
    const alongside = state?.phase === "running" ? (state.alongside ?? {}) : {};
    const may = await mayView(accountOf(request), ticket).catch(() => NOTHING_MAY);
    const deployed = new Set(
      (ticket.runs as { stage: string; status: string }[])
        .filter(({ status }) => status === "succeeded")
        .map(({ stage }) => stage),
    );
    const previews = (stages ?? []).flatMap((stage) =>
      stage.kind !== "deploy"
        ? []
        : stage.environments.flatMap((environment) => {
            const url = previewUrl(environment, branchSegment(ticket.externalId));
            return url !== undefined && deployed.has(deployName(stage.name, environment.name))
              ? [{ stage: stage.name, environment: environment.name, url }]
              : [];
          }),
    );
    return {
      ...ticket,
      failure,
      previews,
      pipeline:
        stages?.map((stage) => ({
          name: stage.name,
          kind: stage.kind,
          environments: stage.kind === "deploy" ? stage.environments.map(({ name }) => name) : [],
          gate: gateKindOf(stage),
          ...(Object.hasOwn(skipped, stage.name) && { skipped: skipped[stage.name] }),
          ...(Object.hasOwn(alongside, stage.name) && {
            alongside: alongside[stage.name]?.passed
              ? ("passed" as const)
              : alongside[stage.name]?.failed
                ? ("failed" as const)
                : ("running" as const),
          }),
        })) ?? null,
      // The flow it takes, to draw with how far it got.
      flow: config === undefined ? null : flowPicture(config),
      may,
    };
  };
  app.get("/api/v1/tickets/:id", ticketView);
  app.get("/api/v1/tickets/:id/changes", async (request) => {
    const { since } = parse(ChangesQuery, request.query);
    const { id, project } = await ticketOf(request);
    if (!options.isConfigured(project)) {
      throw new ApiError(409, "the ticket's project is no longer configured");
    }
    const { rows } = await pool.query<{ project: string }>(
      "select project_id as project from tickets where id = $1",
      [id],
    );
    try {
      return await options.readChanges((rows[0] as { project: string }).project, id, since);
    } catch (error) {
      if (error instanceof NoChangesError) throw new ApiError(404, error.message);
      throw error;
    }
  });

  // How the change came to be and who let it through, to keep for audits.
  app.get("/api/v1/tickets/:id/evidence", async (request, reply) => {
    const { id, project } = await ticketOf(request);
    const { rows } = await pool.query<{ project: string; externalId: string }>(
      `select project_id as project, external_id as "externalId" from tickets where id = $1`,
      [id],
    );
    const row = rows[0];
    if (row === undefined || options.readEvidence === undefined)
      throw new ApiError(404, "no such ticket");
    if (!options.isConfigured(project)) {
      throw new ApiError(409, "the ticket's project is no longer configured");
    }
    const evidence = await options.readEvidence(row.project, id);
    if (evidence === undefined) throw new ApiError(404, "no such ticket");
    const name = `evidence-${project}-${row.externalId}`.replace(/[^A-Za-z0-9._-]/g, "_");
    return reply.header("content-disposition", `inline; filename="${name}.json"`).send(evidence);
  });

  app.get("/api/v1/evidence/key", async () => {
    if (options.evidenceKey === undefined) {
      throw new ApiError(404, "evidence packages are not signed: the instance has no secrets key");
    }
    return options.evidenceKey;
  });

  // What a run recorded, such as a video of its tests: only videos and pictures, never run.
  app.get("/api/v1/tickets/:id/recordings/:run/*", async (request, reply) => {
    const { run, "*": file } = parse(RecordingParams, request.params);
    const { id } = await ticketOf(request);
    const { rows } = await pool.query<{
      project: string;
      files: { path: string; stored?: string }[] | null;
    }>(
      `select t.project_id as project, r.recordings as files from runs r
       join tickets t on t.id = r.ticket_id where r.id = $1 and r.ticket_id = $2`,
      [run, id],
    );
    const found = rows[0];
    const type = recordingType(file);
    const entry = found?.files?.find(({ path }) => path === file);
    if (found === undefined || entry === undefined || type === undefined) {
      throw new ApiError(404, "no such recording");
    }
    const bytes = await options.readRecording?.(found.project, run, entry);
    if (bytes === undefined) throw new ApiError(404, "the recording is no longer kept");
    return reply
      .header("content-type", type)
      .header("content-disposition", "inline")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cache-control", "private, max-age=3600")
      .send(bytes);
  });

  app.get("/api/v1/runs/:id/log", async (request) => {
    const { id } = parse(Id, request.params);
    const { after } = parse(LogQuery, request.query);
    const log = await readRunLog(
      { pool, logs, agent },
      accountOf(request).orgIds,
      id,
      after,
      visibleOf(accountOf(request)),
    );
    if (log === undefined) throw new ApiError(404, "no such run");
    return log;
  });

  /** Applies a human's event, if `check` still agrees once the ticket is locked. */
  const act = async (
    request: FastifyRequest,
    event: TicketEvent,
    check: (state: TicketState, config: FactoryConfig) => void,
  ) => {
    const ticket = await ticketOf(request);
    if (!options.isConfigured(ticket.project)) {
      throw new ApiError(409, "the ticket's project is no longer configured");
    }
    const actor = { type: "user", id: accountOf(request).id } as const;
    const { ignored } = await store.submit(ticket.id, event, actor, check);
    if (ignored !== undefined) throw new ApiError(409, ignored);
    return ticketView(request);
  };

  /**
   * Only the approvers of a stage's gate decide about it, and answer its
   * agent. Where the gate names none, the roles say who may: those that
   * decide its kind of gate, and for questions also those that answer.
   */
  const mayDecide = (
    config: FactoryConfig,
    state: TicketState,
    stage: string,
    { account, project, what }: { account: Account; project: string; what: "decide" | "answer" },
  ): void => {
    const definition = config.stages.find((candidate) => candidate.name === stage);
    // A task may have been changed from an agent to a command, which has no gate.
    if (definition === undefined || definition.kind === "command" || definition.kind === "notify") {
      throw new ApiError(409, `there is no stage \`${stage}\` to decide now`);
    }
    // A deploy stage has approvers per environment: those of the one it waits at. At a
    // `merge` stage, those who may approve code may ask for changes; at a `risk` or
    // `review` stage whose agent gave no answer, or still asks for changes, and at a `check`
    // or `external` stage that gave none, they decide.
    const gates =
      "gate" in definition
        ? [definition.gate]
        : definition.kind === "merge" ||
            definition.kind === "risk" ||
            definition.kind === "review" ||
            definition.kind === "check" ||
            definition.kind === "external"
          ? [{ mode: "review" as const, approvers: [] }]
          : definition.environments
              .filter(({ name }) => state.environment === undefined || name === state.environment)
              .map((environment) => environment.gate);
    let named = false;
    for (const gate of gates) {
      const approvers = resolveApprovers(
        gatePrincipals(config, gate, state.risk),
        options.approvers,
      );
      if (approvers === undefined) continue;
      named = true;
      if (!approvers.some((login) => login.toLowerCase() === account.email.toLowerCase())) {
        throw new ApiError(403, `only the approvers of \`${stage}\` may decide this`);
      }
    }
    if (named) return;
    const kind = gateKindOf(definition);
    const permissions = permissionsIn(account, project);
    if (!(permissions.gates.has(kind) || (what === "answer" && permissions.answers))) {
      throw new ApiError(
        403,
        what === "answer"
          ? `your roles do not answer the agents of ${kind} stages`
          : `your roles do not decide ${kind} gates`,
      );
    }
  };

  const decisionRoute = {
    config: { role: "reviewer", inProject: true },
    bodyLimit: 512 * 1024,
  } as const;
  app.post("/api/v1/tickets/:id/decision", decisionRoute, async (request) => {
    const { stage, attempt, decision, comment, comments } = parse(Decision, request.body);
    const account = accountOf(request);
    const { name } = account;
    const { project } = await ticketOf(request);
    const feedback =
      decision === "rejected"
        ? [
            ...(comment === "" ? [] : [{ author: name, body: comment }]),
            ...comments.map(({ path, line, body }) => ({
              author: name,
              body,
              path,
              ...(line !== undefined && { line }),
            })),
          ]
        : [];
    const event = { type: "gate.decided", stage, decision, feedback, by: name } as const;
    return act(request, event, (state, config) => {
      const objects = state.phase === "merge" && decision === "rejected";
      if (state.phase !== "gate" && state.phase !== "manual" && !objects) {
        throw new ApiError(
          409,
          state.phase === "merge"
            ? "the ticket waits for its pull request to be merged; it can only be sent back"
            : "the ticket is not waiting for a decision",
        );
      }
      if (state.stage !== stage || state.attempt !== attempt) {
        throw new ApiError(409, "the ticket has moved on; look at its current state first");
      }
      mayDecide(config, state, stage, { account, project, what: "decide" });
    });
  });
  app.post("/api/v1/tickets/:id/answers", decisionRoute, async (request) => {
    const { stage, attempt, answers } = parse(Answers, request.body);
    const account = accountOf(request);
    const { name } = account;
    const ticket = await ticketOf(request);
    const questions = (await store.state(ticket.id)).questions ?? [];
    const feedback = answersFeedback(questions, answers, name);
    const event = { type: "questions.answered", stage, attempt, answers: feedback } as const;
    return act(request, event, (state, config) => {
      if (state.phase !== "question") throw new ApiError(409, "the agent asks nothing now");
      if (state.stage !== stage || state.attempt !== attempt) {
        throw new ApiError(409, "the ticket has moved on; look at its current state first");
      }
      if (answers.length !== (state.questions ?? []).length) {
        throw new ApiError(409, "the questions have changed; look at them again");
      }
      mayDecide(config, state, stage, { account, project: ticket.project, what: "answer" });
    });
  });
  // Whoever may decide the stage may take its branch over, and give it back.
  app.post("/api/v1/tickets/:id/take", decisionRoute, async (request) => {
    const account = accountOf(request);
    const { project } = await ticketOf(request);
    return act(request, { type: "ticket.taken", by: account.name }, (state, config) => {
      const why = whyNotTaken(
        state,
        config.stages.find(({ name }) => name === state.stage),
      );
      if (why !== undefined) throw new ApiError(409, why);
      mayDecide(config, state, state.stage ?? "", { account, project, what: "decide" });
    });
  });
  app.post("/api/v1/tickets/:id/give-back", decisionRoute, async (request) => {
    const { message } = parse(GiveBack, request.body);
    const account = accountOf(request);
    const { project } = await ticketOf(request);
    const event = {
      type: "ticket.given_back",
      feedback: givenBackFeedback(account.name, message),
    } as const;
    return act(request, event, (state, config) => {
      if (state.phase !== "taken") throw new ApiError(409, "nobody has taken the ticket over");
      mayDecide(config, state, state.stage ?? "", { account, project, what: "decide" });
    });
  });
  const ticketAdmin = { config: { role: "admin", inProject: true } } as const;
  app.post("/api/v1/tickets/:id/retry", ticketAdmin, async (request) =>
    act(request, { type: "ticket.retried" }, (state) => {
      if (state.phase !== "blocked") throw new ApiError(409, "the ticket is not blocked");
    }),
  );
  app.post("/api/v1/tickets/:id/cancel", ticketAdmin, async (request) =>
    act(request, { type: "ticket.cancelled" }, (state) => {
      if (state.status === "done" || state.status === "cancelled") {
        throw new ApiError(409, `the ticket is ${state.status} already`);
      }
    }),
  );

  // What agents proposed on a ticket: work they noticed but left alone.
  app.get("/api/v1/tickets/:id/follow-ups", ticketViewer, async (request) => {
    const ticket = await ticketOf(request);
    const { rows } = await pool.query(
      `${FOLLOW_UPS} where f.ticket_id = $1 order by f.created_at, f.id`,
      [ticket.id],
    );
    const mayStart = includesRole(roleIn(accountOf(request), ticket.project), "admin");
    return { followUps: rows.map((row) => ({ ...row, mayStart })) };
  });
  // Those still proposed, in the projects the account can see: for whoever starts them.
  app.get("/api/v1/follow-ups", { config: { role: "viewer" } }, async (request) => {
    const { project } = parse(FollowUpQuery, request.query);
    const account = accountOf(request);
    const { rows } = await pool.query<{ project: string }>(
      `${FOLLOW_UPS} where f.org_id = any($1) and f.status = 'proposed'
         and ($2::text is null or p.slug = $2) and ($3::text[] is null or p.slug = any($3))
       order by f.created_at desc, f.id limit 200`,
      [account.orgIds, project ?? null, visibleOf(account)],
    );
    return {
      followUps: rows.map((row) => ({
        ...row,
        mayStart: includesRole(roleIn(account, row.project), "admin"),
      })),
    };
  });
  /** A follow-up of the ticket in the route, still proposed, with what starting it needs. */
  const proposedFollowUp = async (request: FastifyRequest) => {
    const ticket = await ticketOf(request);
    const { followUp } = parse(FollowUpParams, request.params);
    const { rows } = await pool.query<{
      id: string;
      title: string;
      body: string;
      status: string;
      orgId: string;
      projectId: string;
    }>(
      `select f.id, f.title, f.body, f.status, t.org_id as "orgId", t.project_id as "projectId"
       from follow_ups f join tickets t on t.id = f.ticket_id
       where f.id = $1 and f.ticket_id = $2`,
      [followUp, ticket.id],
    );
    const found = rows[0];
    if (found === undefined) throw new ApiError(404, "no such follow-up");
    if (found.status !== "proposed")
      throw new ApiError(409, `the follow-up was ${found.status} already`);
    return { ticket, followUp: found };
  };
  // Starting one is starting work: the project's administrators, as for its tasks.
  app.post(
    "/api/v1/tickets/:id/follow-ups/:followUp/start",
    { config: { role: "admin", inProject: true } },
    async (request) => {
      const { ticket, followUp } = await proposedFollowUp(request);
      const task = (await options.tasks()).find(
        (each) => each.projectId === followUp.projectId && each.task.on.type === "follow-ups",
      )?.task;
      if (task === undefined) {
        throw new ApiError(
          409,
          "no task of this project works on follow-ups: `on: { followUps: true }`",
        );
      }
      const account = accountOf(request);
      const result = await store.startTask(
        {
          orgId: followUp.orgId,
          projectId: followUp.projectId,
          task,
          cause: {
            key: `follow-up:${followUp.id}`,
            group: `follow-up:${followUp.id}`,
            label: followUp.title,
            about: followUpAbout({
              title: followUp.title,
              body: followUp.body,
              project: ticket.project,
              ticket: ticket.externalId,
              ticketTitle: ticket.title,
            }),
          },
        },
        { type: "user", id: account.id },
      );
      if (!result.started) throw new ApiError(409, result.reason);
      await pool.query(
        `update follow_ups set status = 'started', decided_by = $2, decided_at = now(),
           started_ticket_id = $3 where id = $1`,
        [followUp.id, account.id, result.ticketId],
      );
      await audit(pool, actorOf(request), {
        action: "follow_up.start",
        subject: `${ticket.project} ${ticket.externalId}`,
        details: { followUp: followUp.title, ticket: result.externalId },
      });
      return { ticket: result.externalId, ticketId: result.ticketId };
    },
  );
  app.post(
    "/api/v1/tickets/:id/follow-ups/:followUp/dismiss",
    { config: { role: "admin", inProject: true } },
    async (request, reply) => {
      const { ticket, followUp } = await proposedFollowUp(request);
      await pool.query(
        `update follow_ups set status = 'dismissed', decided_by = $2, decided_at = now()
         where id = $1 and status = 'proposed'`,
        [followUp.id, accountOf(request).id],
      );
      await audit(pool, actorOf(request), {
        action: "follow_up.dismiss",
        subject: `${ticket.project} ${ticket.externalId}`,
        details: { followUp: followUp.title },
      });
      return reply.code(204).send();
    },
  );

  // A merged change that failed afterwards: whoever may review the project says so;
  // only its administrators may say it was none, since failures tighten its autonomy.
  app.post(
    "/api/v1/tickets/:id/failure",
    { config: { role: "reviewer", inProject: true } },
    async (request) => {
      const { reason } = parse(FailureReport, request.body);
      const ticket = await ticketOf(request);
      const account = accountOf(request);
      try {
        await reportFailure(pool, {
          ticketId: ticket.id,
          userId: account.id,
          reason,
        });
      } catch (error) {
        if (error instanceof FailureRefused) throw new ApiError(409, error.message);
        throw error;
      }
      await audit(pool, actorOf(request), {
        action: "ticket.failure_reported",
        subject: `${ticket.project} ${ticket.externalId}`,
        details: { reason },
      });
      logger.info("change failure reported", {
        project: ticket.project,
        ticket: ticket.externalId,
      });
      return ticketView(request);
    },
  );
  app.delete("/api/v1/tickets/:id/failure", ticketAdmin, async (request) => {
    const ticket = await ticketOf(request);
    try {
      await dismissFailure(pool, ticket.id, accountOf(request).id);
    } catch (error) {
      if (error instanceof FailureRefused) throw new ApiError(404, error.message);
      throw error;
    }
    await audit(pool, actorOf(request), {
      action: "ticket.failure_dismissed",
      subject: `${ticket.project} ${ticket.externalId}`,
    });
    return ticketView(request);
  });

  // Whatever is not a route of the API needs a login to find out, and is not a page either.
  app.get("/api/*", async () => {
    throw new ApiError(404, "not found");
  });
  if (options.pages) servePages(app, options.pages);

  return app;
}

/** For the settings' history: `default openai/gpt-x; allowed openai/*`. */
function describeModels(models: {
  aliases: Record<string, string>;
  allowed: string[];
  fallbacks?: Record<string, string[]>;
}): string {
  const aliases = Object.entries(models.aliases).map(([name, model]) => `${name} ${model}`);
  const fallbacks = Object.entries(models.fallbacks ?? {}).map(
    ([model, then]) => `${model} then ${then.join(", ")}`,
  );
  return [
    aliases.length > 0 ? aliases.join(", ") : "no aliases",
    models.allowed.length > 0 ? `allowed ${models.allowed.join(", ")}` : "any model allowed",
    ...(fallbacks.length > 0 ? [`fallbacks ${fallbacks.join("; ")}`] : []),
  ].join("; ");
}

/** The stage packs' routes: only for all projects. */
const PACK_DOCS: Record<string, RouteDoc> = {
  "PUT /api/v1/policies/packs/:name": {
    summary: "Adds a stage pack, or takes it at another tag or commit",
    description:
      "The body is `{ repository, ref, scm? }`. nightmill reads the pack first: one it cannot read, or whose stages and flows are wrong, is refused with why. It counts once nightmill restarts, as after any change of the settings. See docs/factory-yaml.md#stage-packs.",
    body: StagePackInput,
    answer: "`{ version }`",
  },
  "PUT /api/v1/policies/check-registries": {
    summary: "Sets the registries whose images group maintainers may run as checks",
    description:
      "The body is `{ registries }`, each a registry or a path in one, such as `ghcr.io/acme/`. A group's maintainers may then add `check` stages with images from them, pinned by digest; administrators choose any image.",
    body: CheckRegistriesInput,
    answer: "`{ version }`",
  },
  "POST /api/v1/policies/stages/test": {
    summary: "Tries an `external` stage's system, changing nothing there",
    description:
      'The body is `{ name, stage }`, the stage as `factory.yaml` writes one. An address gets a signed `{ "type": "stage.test" }` request, which its receiver answers with 2xx; Jira is asked for the project and its issue type, ServiceNow for change requests, with the stage\'s secret. The stage need not be saved.',
    body: StageTestInput,
    answer: "`{ ok, said }`: whether it worked, and what the system answered or why it failed",
  },
  "DELETE /api/v1/policies/packs/:name": {
    summary: "Removes a stage pack",
    answer: "`{ version }`",
  },
  "GET /api/v1/policies/packs/:name/tags": {
    summary: "Lists the tags of a stage pack's repository, to choose its next version",
    answer: "`{ tags: [{ name, commit }] }`, the newest first",
  },
  "POST /api/v1/policies/packs/:name/preview": {
    summary: "Shows what a stage pack at another ref changes in the library",
    description: "The body is `{ ref }`. Stores nothing in the settings.",
    answer:
      "`PackPreviewView`: `{ commit, changes: [{ kind, name, change: added | removed | changed, before, after }] }`",
  },
};

/** The policies' routes, for what all projects get or, under a prefix, for a project group. */
function policiesDocs(prefix: string, part: string): Record<string, RouteDoc> {
  return {
    [`PUT ${prefix}/:kind/:name`]: {
      summary: `Adds or changes a principle or skill${part}`,
      description: "`kind` is `principles` or `skills`; a skill also has a `description`.",
      body: z.union([SkillInput, PrincipleInput]),
      answer: "`{ version }`",
    },
    [`DELETE ${prefix}/:kind/:name`]: {
      summary: `Removes a principle or skill${part}`,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/stages/:name`]: {
      summary: `Adds or changes a stage of the library${part}`,
      description:
        'The body is the stage as `factory.yaml` writes one, such as `{ "kind": "review", "prompt": "…" }`. Projects use it as `uses: org://<name>`; what depends on their pipeline is checked there. `?preview=true` answers which projects it changes, without storing it.',
      body: LibraryStageInput,
      answer: "`{ version }`",
    },
    [`DELETE ${prefix}/stages/:name`]: {
      summary: `Removes a stage of the library${part}`,
      answer: "`{ version }`",
    },
    [`POST ${prefix}/flows/check`]: {
      summary: `Checks a flow as projects would take it, and how it runs${part}`,
      description:
        "The body has the flow's `stages` and `edges` as `factory.yaml` writes them. The answer says what is wrong, by where, with the library's stages, the models and the minimum gates, and the flow as a picture: its nodes and the ways between them, as the engine follows them, with the required stages added. Stores nothing.",
      body: FlowCheckInput,
      answer:
        "`FlowCheckView`: `{ problems: [{ path, message }], picture: { nodes, edges } | null }`",
    },
    [`PUT ${prefix}/flows/:name`]: {
      summary: `Writes the draft of a flow's next version${part}`,
      description:
        "The body has the flow's `stages` and `edges` as `factory.yaml` writes them, and optionally its `title` and `description`. Projects do not see a draft: `POST …/publish` makes it the next version. `?preview=true` answers which projects it changes, without storing it.",
      body: LibraryFlowInput,
      answer: "`{ version }`",
    },
    [`POST ${prefix}/flows/:name/publish`]: {
      summary: `Publishes the draft of a flow as its next version${part}`,
      description:
        "Projects that follow the flow (`org://<name>`) take it for their next tickets; those that pin a version (`org://<name>@<n>`) keep theirs, and tickets under way keep the flow they started with. `?preview=true` answers which projects it changes.",
      answer: "`{ version }`",
    },
    [`DELETE ${prefix}/flows/:name/draft`]: {
      summary: `Drops the draft of a flow${part}`,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/flow-policy`]: {
      summary: `Sets which flows projects may take${part}`,
      description:
        "`open`: any, and stages of their own. `choose`: only those in `offer` (`org://<name>` or `nightmill://<name>`, each version, or one with `@<version>`). `enforced`: `flow` for every ticket, or the `flow` of the first of `rules` whose `labels` the ticket has; projects name none. A group's policy replaces the company's for its projects. `?preview=true` names the projects it changes.",
      body: FlowPolicyInput,
      answer: "`{ version }`",
    },
    [`DELETE ${prefix}/flow-policy`]: {
      summary: `Removes the flow policy${part}: a group's projects then follow the company's`,
      answer: "`{ version }`",
    },
    [`DELETE ${prefix}/flows/:name`]: {
      summary: `Removes a flow with all its versions${part}`,
      description: "Projects that name it no longer pass their checks; `?preview=true` names them.",
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/minimum`]: {
      summary: `Sets the minimum gates${part}`,
      body: PoliciesMinimum,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/models`]: {
      summary: `Sets which models may be used, and how much they may cost${part}`,
      body: ModelRulesInput,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/budget`]: {
      summary: `Sets what may be spent on models, per UTC day and month, and when to alert${part}`,
      body: BudgetInput,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/costs`]: {
      summary: `Sets what a ticket may cost before a person has to let it go on, and when costs are unusual${part}`,
      body: CostRulesInput,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/autonomy`]: {
      summary: `Sets when nightmill tightens a project's autonomy by itself${part}`,
      body: AutonomyRulesInput,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/runs`]: {
      summary: `Sets how many runs may go on at once, and their priority${part}`,
      body: RunRulesInput,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/mcp`]: {
      summary: `Sets the MCP servers projects may name${part}`,
      body: PoliciesMcp,
      answer: "`{ version }`",
    },
    [`PUT ${prefix}/registries`]: {
      summary: `Sets the private package registries runs may read${part}`,
      description:
        "By name, as the egress proxy's `registries` defines them, with their addresses and credentials. Runs of stages that may use the network read them through the proxy, read-only.",
      body: PoliciesRegistries,
      answer: "`{ version }`",
    },
  };
}

/**
 * What the API reference says about each route; a test keeps it complete.
 * The keys are those of TOKEN_ROUTES.
 */
export const ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  "GET /api/v1/health": { summary: "Says that the server runs", answer: '`{ status: "ok" }`' },
  "GET /api/v1/metrics": {
    summary: "Numbers for Prometheus",
    description: "In Prometheus' text format; see docs/observability.md.",
    answer: "text",
  },
  "GET /api/v1/openapi.json": { summary: "This description of the API", answer: "OpenAPI 3.1" },
  "POST /api/v1/hooks/:scm": {
    summary: "Takes a webhook delivery of an SCM host",
    description: "Such as GitHub's or GitLab's; checked by the host's signature or token.",
    rawBody: "The delivery, as the host sends it.",
    status: 202,
    answer: "`{ accepted: true }`",
  },
  "POST /api/v1/hooks/stages/:run": {
    summary: "Takes another system's answer to an external stage",
    description:
      "Signed with the stage's secret (`x-nightmill-timestamp`, `x-nightmill-signature`); taken once, while the run waits. See docs/factory-yaml.md#external-stages.",
    rawBody: "`{ run, outcome: approved | rejected, comment?, by?, url? }`",
    status: 202,
    answer: "`{ accepted: true }`",
  },
  "POST /api/v1/hooks/sentry/:slug": {
    summary: "Takes an alert from Sentry's integration",
    description: "Checked by the integration's signature; starts the project's `alert` tasks.",
    rawBody: "The delivery, as Sentry sends it.",
    status: 202,
    answer: "`{ tickets: TicketView[] }`, those it started",
  },
  "POST /api/v1/projects/:slug/alerts": {
    summary: "Starts the project's alert tasks",
    description: "Takes Alertmanager's, Sentry's or a plain format; see docs/tasks.md.",
    rawBody: "An alert: Alertmanager's webhook, Sentry's, or a plain format.",
    status: 202,
    answer: "`{ tickets: TicketView[] }`, those it started",
  },
  "POST /api/v1/session": {
    summary: "Logs in, and sets the session cookie",
    body: Login,
    answer: "SessionView",
  },
  "POST /api/v1/setup": {
    summary: "Creates the first administrator, with the code setup.sh printed",
    body: FirstAdmin,
    answer: "SessionView",
  },
  "GET /api/v1/login": {
    summary: "Whether one can sign in at a provider, and whether setup is open",
    answer: "LoginView",
  },
  "GET /api/v1/login/oidc": {
    summary: "Sends the browser to the identity provider",
    status: 303,
  },
  "GET /api/v1/login/oidc/callback": {
    summary: "Where the identity provider sends the browser back",
    status: 303,
  },
  "GET /api/v1/session": { summary: "Who is signed in, and their role", answer: "SessionView" },
  "DELETE /api/v1/session": { summary: "Logs out", status: 204 },
  "POST /api/v1/password": {
    summary: "Changes one's password, and ends one's other sessions",
    body: PasswordChange,
    status: 204,
  },
  "GET /api/v1/audit": {
    summary: "The audit log, newest first",
    query: AuditQuery,
    answer: "`{ events: AuditEventView[], more }`",
  },
  "GET /api/v1/onboarding": { summary: "Where the guided setup is", answer: "OnboardingView" },
  "PUT /api/v1/onboarding": {
    summary: "Stores the guided setup's answers and step",
    body: OnboardingUpdate,
    answer: "OnboardingView",
  },
  "GET /api/v1/setup/updates": {
    summary: "This version, and the latest release",
    answer: "UpdatesView",
  },
  "GET /api/v1/setup/backups": {
    summary: "The deployment's backups and their copies",
    answer: "BackupsView",
  },
  "GET /api/v1/setup/recordings": {
    summary: "Where test recordings are kept, how long, and how much there is",
    answer: "RecordingsSetupView",
  },
  "PUT /api/v1/setup/recordings": {
    summary: "Sets how long test recordings stay, and where",
    description:
      "Without `s3`, `azure` or `webdav`, on this server. With one, checks first that the storage takes them; the secrets are kept apart from those of the backups. The server restarts to apply it.",
    body: RecordingsSetup,
    answer: "`{ version }`",
  },
  "PUT /api/v1/setup/backups/copies": {
    summary: "Sets up encrypted copies of the backups in S3-compatible storage",
    description: "Checks first that the storage takes them.",
    body: CopiesSetup,
    answer: "`{ version }`",
  },
  "DELETE /api/v1/setup/backups/copies": {
    summary: "Stops the copies, and removes their stored key; the copies stay",
    answer: "`{ version }`",
  },
  "POST /api/v1/setup/backups/copies/run": {
    summary: "Copies the backups now",
    answer: "CopiesView",
  },
  "POST /api/v1/setup/backups/secrets": {
    summary: "Downloads the secrets a new host needs, encrypted with a passphrase",
    description:
      "Only with a session of an account with a password, given again. The passphrase has at least 16 characters. Signed in the audit log. Decrypt with `nightmill secret decrypt`.",
    body: SecretsDownload,
    answer: "A file, `nightmill-secrets-<time>.json`",
  },
  "GET /api/v1/policies": { summary: "The organization's policies", answer: "PoliciesView" },
  ...policiesDocs("/api/v1/policies", ""),
  ...PACK_DOCS,
  ...policiesDocs("/api/v1/policies/groups/:group", " for a project group"),
  "PUT /api/v1/policies/groups/:group": {
    summary: "Adds or changes a project group",
    body: GroupInput,
    answer: "`{ version }`",
  },
  "DELETE /api/v1/policies/groups/:group": {
    summary: "Removes a project group, with all of its part",
    answer: "`{ version }`",
  },
  "PUT /api/v1/projects/:slug/models": {
    summary: "Sets which models a project may use",
    body: ModelRulesInput,
    answer: "`{ version }`",
  },
  "PUT /api/v1/projects/:slug/costs": {
    summary:
      "Sets a project's own cost limit per ticket and factor of unusual costs; `null` turns one off, left out: as its groups' and the policies'",
    body: CostRulesInput,
    answer: "`{ version }`",
  },
  "PUT /api/v1/projects/:slug/runs": {
    summary: "Sets a project's own limit of runs at once, and its priority",
    body: RunRulesInput,
    answer: "`{ version }`",
  },
  "GET /api/v1/tokens": {
    summary: "API tokens that can still be used; never the token",
    answer: "`{ tokens: ApiTokenView[] }`",
  },
  "POST /api/v1/tokens": {
    summary: "Makes an API token, shown only now",
    body: TokenInput,
    status: 201,
    answer: "NewApiTokenView",
  },
  "DELETE /api/v1/tokens/:name": { summary: "Revokes an API token at once", status: 204 },
  "POST /api/v1/cli/logins": {
    summary: "Starts signing in a command line through the browser",
    description:
      "For the `nightmill` command line. Answers the `code` the person confirms at `url`, signed in, and the `id` and `secret` to pick up the token with; it waits 10 minutes.",
    body: CliLoginStart,
    answer: "`{ id, secret, code, url, expiresIn, interval }`",
    status: 201,
  },
  "POST /api/v1/cli/logins/:id/token": {
    summary: "Picks up the token of a sign-in that the person confirmed",
    description:
      "202 while it waits, 403 if it was refused, 404 if there is none. The token is given once, and acts as the person who confirmed it, with their roles, on the routes API tokens reach; it expires after 90 days.",
    body: CliLoginPoll,
    answer: "`{ token, email }`",
  },
  "GET /api/v1/cli/logins/:code": {
    summary: "The command line that waits for this code, to confirm it",
    answer: "`{ name, address, expiresAt }`",
  },
  "POST /api/v1/cli/logins/:code": {
    summary: "Confirms or refuses a command line's sign-in, as yourself",
    body: CliLoginDecision,
    status: 204,
  },
  "GET /api/v1/session/tokens": {
    summary: "Your own tokens, such as of the command lines you signed in",
    answer: "`{ tokens: PersonalTokenView[] }`",
  },
  "DELETE /api/v1/session/tokens/:id": {
    summary: "Signs out one of your command lines: revokes its token",
    status: 204,
  },
  "POST /api/v1/mcp": {
    summary: "nightmill's MCP server, for assistants such as Claude Code, Codex or ChatGPT",
    description:
      "A JSON-RPC request of the Model Context Protocol (Streamable HTTP, answered with JSON, no sessions): `initialize`, `tools/list`, `tools/call`, `ping`. The tools act as the caller, through the routes a personal token reaches. Without a token it answers 401 with `WWW-Authenticate` naming `/.well-known/oauth-protected-resource`, from where an assistant signs in with OAuth. See [Assistants](assistants.md).",
    answer: "A JSON-RPC answer; 202 for a notification",
  },
  "GET /api/v1/mcp": {
    summary: "Not offered: the MCP server has no event stream, so this answers 405",
    answer: "405, `{ error }`",
  },
  "GET /api/v1/oauth/requests/:id": {
    summary: "What an app asks, to let it act for you: its name and where it goes back to",
    answer: "`{ client, redirectUri, expiresAt }`; 404 if nothing waits",
  },
  "POST /api/v1/oauth/requests/:id": {
    summary: "Lets an app act for you, or refuses it (not with a token)",
    description:
      "`{ approve }`. Answers where the browser goes next: back to the app, with a code it trades for a personal token, or with `access_denied`.",
    answer: "`{ redirect }`",
  },
  "GET /api/v1/push": {
    summary:
      "Push messages to your browsers: the server's key to subscribe with, null when they are off, and your browsers",
    answer: "`{ publicKey: string | null, subscriptions: PushSubscriptionView[] }`",
  },
  "POST /api/v1/push/subscriptions": {
    summary:
      "Adds a browser of yours, as its PushSubscription gives it: `{ endpoint, keys: { p256dh, auth }, label }`. Only the browsers' push services are accepted",
    answer: "`{ id }`",
    status: 201,
  },
  "DELETE /api/v1/push/subscriptions/:id": {
    summary: "Removes one of your browsers: it gets no more messages",
    status: 204,
  },
  "POST /api/v1/push/test": {
    summary: "Sends a message to all of your browsers, to try them",
    answer: "`{ sent, failed }`",
  },
  "GET /api/v1/snoozes": {
    summary: "The tickets you put aside in Needs you, until when",
    answer: "`{ snoozes: { ticketId, since, until }[] }`",
  },
  "PUT /api/v1/tickets/:id/snooze": {
    summary:
      "Puts a ticket that waits aside for you, `{ until }` at most 31 days ahead: Needs you shows it again then, or once it waits for something else",
    status: 204,
  },
  "DELETE /api/v1/tickets/:id/snooze": {
    summary: "Shows a ticket you put aside again",
    status: 204,
  },
  "DELETE /api/v1/session/token": {
    summary: "Signs out the command line making the request: revokes its own token",
    status: 204,
  },
  "GET /api/v1/users": { summary: "The accounts", answer: "`{ users: UserView[] }`" },
  "GET /api/v1/roles": {
    summary: "The roles there are: what each may reach, and which gates it decides",
    answer: "RolesView",
  },
  "PUT /api/v1/roles": {
    summary: "Sets the company roles as a whole",
    description:
      "viewer, reviewer and admin stay as they are. 409 for a role people still have that is left out, or if nobody would be an administrator.",
    body: RolesChange,
    answer: "`{ version }`",
  },
  "POST /api/v1/users": {
    summary: "Adds an account, with a password shown only now",
    body: NewUser,
    status: 201,
    answer: "NewPasswordView",
  },
  "PUT /api/v1/users/:email/role": {
    summary: "Changes an account's role",
    description: "Not for one's own account, nor for those the provider decides about.",
    body: RoleChange,
    status: 204,
  },
  "POST /api/v1/users/:email/password": {
    summary: "Sets a new password, shown once, and logs the account out everywhere",
    answer: "NewPasswordView",
  },
  "DELETE /api/v1/users/:email": {
    summary: "Takes away an account's access",
    description: "Not one's own; at least one administrator stays.",
    status: 204,
  },
  "GET /api/v1/projects": {
    summary: "Projects with their cost, tickets, budgets and autonomy",
    answer: "`{ projects: ProjectView[] }`",
  },
  "GET /api/v1/projects/:slug/readiness": {
    summary: "How ready the project's repository is for nightmill",
    description:
      "Read from the default branch as it is now, without running anything: a score from 0 to 100 and each finding, such as tests, CI, agent instructions and the architecture model, with what to do about what is missing. For the project's reviewers.",
    answer: "`{ readiness: Readiness }`",
  },
  "POST /api/v1/projects/:slug/readiness/tickets": {
    summary: "Makes tickets of what the readiness check found missing",
    description:
      "For the project's administrators: one ticket per missing finding, or those in `keys`, for the project's task with `on: { readiness: true }` (409 without one). A finding with an open ticket gets no second one.",
    body: ReadinessTickets,
    answer: "`{ tickets: { finding, ticket, started, reason? }[] }`",
  },
  "POST /api/v1/projects/:slug/autonomy/restore": {
    summary: "Gives a project back the autonomy nightmill took",
    description:
      "For the project's administrators. nightmill tightens a project that approves or merges by itself when too many of its recent merged changes failed or came back; only a person gives that back. Tickets merged before no longer count. 409 if it is not tightened.",
    answer: "`{ autonomy: AutonomyView | null }`",
  },
  "GET /api/v1/setup/projects": {
    summary: "The projects, with what nightmill keeps of them and their pipelines",
    answer: "ProjectsSettingsView",
  },
  "PUT /api/v1/setup/projects/:slug": {
    summary: "Changes a project's name, tickets, budget or roles",
    description:
      "Only what nightmill keeps; its factory.yaml is in the repository. 409 where nightmill.yaml sets the projects. The server restarts to apply it.",
    body: ProjectChange,
    answer: "`{ restart: true }`",
  },
  "DELETE /api/v1/setup/projects/:slug": {
    summary: "Removes a project: nightmill works on it no more",
    description:
      "Its tickets, runs and costs stay, and continue if it is added again; the repository is left as it is. Refused while nightmill works on one of its tickets. The server restarts to apply it.",
    answer: "`{ restart }`",
  },
  "POST /api/v1/setup/projects/:slug/factory": {
    summary: "Proposes a change of a project's factory.yaml as a pull request",
    description:
      "Gates and models of the stages it defines itself, risk.autoApprove and risk.autoMerge, and pullRequest.failedChecks and pullRequest.comments; or `flow`, its own stages and edges as a whole. Checked as nightmill reads the file; it takes effect once merged.",
    body: FactoryChange,
    answer: "`{ pullRequest, changes }`",
  },
  "GET /api/v1/setup/projects/:slug/flow": {
    summary: "A project's own flow, as its factory.yaml writes it",
    description:
      "Its `stages` and `edges` as written, to change in the flow editor, and `takes`: the flow it takes instead (`flows.default`), or null.",
    answer: "`{ stages, edges, takes }`",
  },
  "POST /api/v1/setup/projects/:slug/flow/check": {
    summary: "Checks a flow as a project would take it, and how it runs",
    description:
      "The body has the flow's `stages` and `edges`. Checked with the project's groups' library, models, minimum gates and required stages. Stores nothing.",
    body: FlowCheckInput,
    answer:
      "`FlowCheckView`: `{ problems: [{ path, message }], picture: { nodes, edges } | null }`",
  },
  "POST /api/v1/projects": {
    summary: "Adds a project, and proposes its factory.yaml as a pull request",
    body: NewProject,
    answer: "`{ slug, pullRequest }`",
  },
  "GET /api/v1/costs": {
    summary: "Cost and tokens by project, stage and model",
    query: CostQuery,
    answer: "`{ costs: CostView[], budgets: SharedBudgetView[] }`",
  },
  "GET /api/v1/costs/export": {
    summary:
      "What runs cost, as CSV: by UTC day, project, stage and model, `from` to `to` (both included; default the current month)",
    query: CostExportQuery,
    answer: "`text/csv`",
  },
  "GET /api/v1/delivery": {
    summary:
      "How the projects deliver, week by week (UTC, from Monday): accepted tickets, lead time, autonomy, interventions, rework, cost and production alerts; for all projects, each group and each project",
    query: DeliveryQuery,
    answer: "`{ scopes: { kind, name, weeks: DeliveryWeek[] }[] }`",
  },
  "GET /api/v1/tasks": {
    summary: "The tasks of all projects, when they are due, and their last ticket",
    answer: "`{ tasks: TaskView[] }`",
  },
  "POST /api/v1/projects/:slug/tasks/:name/start": {
    summary: "Starts a task now",
    description:
      "409 while its last ticket is open, if it needs a pull request, or if there is nothing to learn from.",
    answer: "TicketView, of the ticket it started",
  },
  "GET /api/v1/quality": {
    summary: "How the work of each stage was received, and the latest comparisons",
    answer: "`{ quality, evals }`",
  },
  "POST /api/v1/projects/:slug/evals": {
    summary: "Repeats runs, to compare a model or prompt",
    body: EvalBody,
    answer: "`{ eval }`",
  },
  "GET /api/v1/settings": {
    summary: "The settings that count, where each comes from, and the stored ones",
    answer: "SettingsView",
  },
  "GET /api/v1/settings/versions": {
    summary: "Every stored version of the settings, newest first",
    answer: "`{ versions: SettingsVersionView[] }`",
  },
  "PUT /api/v1/settings": {
    summary: "Stores settings as a new version; the server restarts to use them",
    description: "409 if `base` is not the latest version.",
    body: SettingsChange,
    answer: "`{ version }`",
  },
  "GET /api/v1/prices": {
    summary: "Model prices: those set, the list, the default, and those in use",
    answer: "PricesView",
  },
  "GET /api/v1/agents": {
    summary: "The company's coding agents, their limits, and the projects that use each",
    answer: "`{ agents, plugins, missingImages, versions, changeable, source }`",
  },
  "PUT /api/v1/agents/:name": {
    summary: "Adds or changes a coding agent",
    description:
      "Its runtime and, for Claude Code, the credential kind, the budget per run and OpenCode for other models. Its other settings stay. The server restarts to apply it.",
    body: AgentChange,
    answer: "`{ version, restart }`",
  },
  "DELETE /api/v1/agents/:name": {
    summary: "Removes a coding agent no project and no risk rating uses",
    answer: "`{ version, restart }`",
  },
  "GET /api/v1/registries": {
    summary: "Logins to private image registries, and the runner's key to seal them for",
    description: "Never the passwords or tokens: they are sealed for the runner.",
    answer: "RegistriesView",
  },
  "PUT /api/v1/registries/images/:registry": {
    summary: "Sets the login to a private image registry",
    description:
      "`password` is sealed in the browser for the runner's `sealingKey` under `registry login <registry> for <username>`: nightmill stores and passes it on, but cannot read it. Runs whose image comes from that registry pull with it. The server restarts to apply it.",
    body: ImageRegistryChange,
    answer: "`{ version, restart }`",
  },
  "DELETE /api/v1/registries/images/:registry": {
    summary: "Removes the login to a private image registry",
    answer: "`{ version, restart }`",
  },
  "PUT /api/v1/registries/packages/:name": {
    summary: "Sets up a private package registry in the egress proxy",
    description:
      "`sealed` is the credential, sealed in the browser for the egress proxy's key under `registry_<name>_token for <url>` (dashes as underscores); none for `credential: none`. The proxy checks the address and opens the credential once. 409 where the proxy's file sets it, or where its operator turned this off.",
    body: PackageRegistryChange,
    answer: "204",
  },
  "DELETE /api/v1/registries/packages/:name": {
    summary: "Removes a package registry set up in the web interface, and its credential",
    answer: "204",
  },
  "PUT /api/v1/prices": {
    summary: "Sets or removes the price of a model",
    body: PriceChange,
    answer: "`{ version }`",
  },
  "GET /api/v1/secrets": {
    summary:
      "Secrets stored in nightmill, and who set them when, and those the configuration uses; never the value",
    answer: "`{ available, vault, secrets, needed }`",
  },
  "GET /api/v1/secrets/:name": {
    summary: "Whether a secret is there, stored in nightmill or as a file; never the value",
    answer: "`{ name, available, stored, file, updatedAt }`",
  },
  "PUT /api/v1/secrets/:name": {
    summary: "Stores a secret; the server restarts to use it",
    body: SecretValue,
    status: 204,
  },
  "DELETE /api/v1/secrets/:name": { summary: "Removes a stored secret", status: 204 },
  "POST /api/v1/setup/github": {
    summary: "Starts creating the GitHub App",
    description: "Answers where to send the browser, with the app's manifest.",
    body: GitHubAppStart,
    answer: "`{ action, manifest }`",
  },
  "GET /api/v1/setup/github/callback": {
    summary: "Where GitHub sends the browser back after creating the app",
    query: GitHubAppReturn,
    status: 303,
  },
  "PUT /api/v1/setup/login": {
    summary: "Sets up sign-in through OpenID Connect",
    description: "Checks first that the provider answers.",
    body: LoginSetup,
    answer: "`{ version }`",
  },
  "GET /api/v1/setup/repositories": {
    summary: "Repositories the code hosts let nightmill work on",
    answer: "`{ repositories: RepositoryChoiceView[] }`",
  },
  "GET /api/v1/setup/model": {
    summary: "The egress proxy's model providers and credentials",
    answer: "`{ sealingKey, credentials, managed? }`",
  },
  "PUT /api/v1/setup/model/:name": {
    summary: "Sets a model credential, sealed in the browser for the egress proxy",
    body: SealedCredential,
    status: 204,
  },
  "GET /api/v1/setup/model/providers/:name/models": {
    summary: "The models a provider lists",
    answer: "`{ models: string[] }`",
  },
  "PUT /api/v1/setup/model/providers/:name": {
    summary: "Adds or changes a model provider",
    body: ProviderInput,
    status: 204,
  },
  "DELETE /api/v1/setup/model/providers/:name": {
    summary: "Removes a model provider, and its credential",
    status: 204,
  },
  "GET /api/v1/tickets": {
    summary: "Tickets, latest change first, with what there is to decide",
    description:
      "Waiting tickets have `may`: whether the account may decide their gate or answer their agent now.",
    query: TicketQuery,
    answer:
      "`{ tickets: TicketView[], more: boolean, next: string | null }`: `more` when `limit` left some out; then `next` as `after` gives the next page",
  },
  "GET /api/v1/tickets/:id": {
    summary: "A ticket with its pull request, runs, history and pipeline",
    description:
      "Each stage has the kind of its `gate`; `may` says whether the account may decide the gate or answer the agent now.",
    answer: "TicketDetailView",
  },
  "GET /api/v1/tickets/:id/changes": {
    summary: "What the agent changed, riskiest files first",
    query: ChangesQuery,
    answer: "Changes, as in factory/changes.ts",
  },
  "GET /api/v1/stops": {
    summary: "The emergency stops that are set",
    answer: "`{ stops: { scope, name, reason, by, at }[] }`",
  },
  "PUT /api/v1/stops": {
    summary:
      "Stops all runs of the instance, a project group or a project, and holds those to come (admin)",
    body: StopInput,
    answer: "`{ stopped }`: how many running runs it stopped",
  },
  "DELETE /api/v1/stops": {
    summary: "Lifts an emergency stop: the tickets it held go on (admin)",
    query: StopTarget,
    answer: "`{ resumed: true }`",
  },
  "GET /api/v1/notifications": {
    summary: "Where nightmill tells that tickets wait for a person (admin)",
    answer: "`{ channels: NotificationChannelView[] }`",
  },
  "POST /api/v1/notifications/:name/test": {
    summary: "Sends a test message to a channel (admin)",
    answer: "`{ sent: true }`, or 502 with why it did not get there",
  },
  "GET /api/v1/audit/verify": {
    summary:
      "Follows the audit log's hash chain and says whether it holds, signed with the evidence key (admin)",
    answer:
      "`{ ok, entries, head: { seq, hash, at } | null, broken?: { seq, reason }, checkedAt, signature }`",
  },
  "GET /api/v1/audit/forwarding": {
    summary:
      "Where `audit.forward` in nightmill.yaml sends the audit log, and how far each got (admin); never the addresses",
    answer: "`{ targets: { name, kind, seq, behind, sentAt, error }[] }`",
  },
  "GET /api/v1/audit/export": {
    summary:
      "Audit entries after `after`, oldest first, with their place in the hash chain (admin): for a SIEM",
    answer:
      "`{ entries: { seq, hash, at, actor, action, subject, details }[], next }`: ask again with `after=next`",
  },
  "PUT /api/v1/policies/exceptions": {
    summary:
      "Lets a project off one of the policies' rules until a day, with a reason and an owner (admin)",
    answer: "`{ version }`: the settings version it made",
  },
  "DELETE /api/v1/policies/exceptions": {
    summary: "Ends an exception now (admin): `?project=…&rule=…`",
    answer: "`{ version }`",
  },
  "GET /api/v1/compliance": {
    summary:
      "Each project against the policies' rules: whether it meets them, what they change, its exceptions",
    answer: "`{ projects: ComplianceView[] }`",
  },
  "GET /api/v1/tickets/:id/evidence": {
    summary:
      "The ticket's evidence package: how its change came to be and who let it through, signed",
    answer: "SignedEvidence, as in factory/evidence.ts",
  },
  "GET /api/v1/evidence/key": {
    summary: "The public key that signs evidence packages",
    answer: '`{ algorithm: "ed25519", keyId, publicKey }`, the key as PEM',
  },
  "GET /api/v1/runs/:id/log": {
    summary: "What the agent did in a run",
    query: LogQuery,
    answer: "RunLogView",
  },
  "POST /api/v1/tickets/:id/decision": {
    summary: "Decides a gate",
    description: "409 if the ticket has moved on since the run named.",
    body: Decision,
    answer: "TicketDetailView",
  },
  "POST /api/v1/tickets/:id/answers": {
    summary: "Answers what the agent asks",
    body: Answers,
    answer: "TicketDetailView",
  },
  "POST /api/v1/tickets/:id/retry": {
    summary: "Runs a blocked stage again",
    answer: "TicketDetailView",
  },
  "POST /api/v1/tickets/:id/cancel": {
    summary: "Stops working on a ticket",
    answer: "TicketDetailView",
  },
  "GET /api/v1/tickets/:id/follow-ups": {
    summary: "What the ticket's agents proposed and left alone",
    description:
      "Follow-ups in every state: `proposed`, `started` (with the ticket it became) or `dismissed`, oldest first. `mayStart`: whether you may start or dismiss them.",
    answer:
      "`{ followUps: { id, title, body, status, createdAt, decidedAt, decidedBy, project, ticketId, ticket, ticketTitle, startedTicketId, startedTicket, mayStart }[] }`",
  },
  "POST /api/v1/tickets/:id/follow-ups/:followUp/start": {
    summary: "Starts a follow-up as a ticket of the project's follow-up task",
    description:
      "For the project's administrators, with a task `on: { followUps: true }` (409 without one). 409 once it was started or dismissed.",
    answer: "`{ ticket, ticketId }`",
  },
  "POST /api/v1/tickets/:id/follow-ups/:followUp/dismiss": {
    summary: "Dismisses a follow-up",
    description: "For the project's administrators. 409 once it was started or dismissed.",
    status: 204,
  },
  "GET /api/v1/follow-ups": {
    summary: "Follow-ups still proposed, in the projects you can see",
    description: "Newest first, at most 200, with the ticket each came from and `mayStart`.",
    query: FollowUpQuery,
    answer: "`{ followUps: { id, title, body, project, ticketId, ticket, mayStart, … }[] }`",
  },
  "POST /api/v1/tickets/:id/take": {
    summary: "Takes the ticket over, to work on its branch by hand",
    description:
      "For whoever may decide the stage, once its agent's work is over: at the gate, blocked, or asking. nightmill waits, in the phase `taken`, until it is given back. The branch is `change.branch` of the answer.",
    answer: "TicketDetailView",
  },
  "POST /api/v1/tickets/:id/give-back": {
    summary: "Gives a ticket that was taken over back to the agent",
    description:
      "The stage runs again from the branch as the developer left it, with the message, and its work is published, reviewed and decided at the gate like any other.",
    body: GiveBack,
    answer: "TicketDetailView",
  },
  "POST /api/v1/tickets/:id/failure": {
    summary: "Reports that the ticket's merged change failed afterwards",
    description:
      "For whoever may review the project, once the change is merged: an incident, a rollback, or a fix that had to follow. It counts as a change failure in the delivery metrics and in the project's autonomy. 409 if the change was not merged, or a failure is recorded already. Reverts on the target branch are found by nightmill itself.",
    body: FailureReport,
    answer: "TicketDetailView",
  },
  "DELETE /api/v1/tickets/:id/failure": {
    summary: "Says that the recorded failure was none",
    description:
      "For the project's administrators. The failure stays on the ticket, dismissed, and no longer counts; a revert is not recorded again. 404 if there is none.",
    answer: "TicketDetailView",
  },
};
