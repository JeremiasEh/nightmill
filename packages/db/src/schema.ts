/**
 * Postgres schema for nightmill's run state.
 *
 * Conventions:
 * - Every tenant-owned row carries `org_id`. Child rows reference their parent
 *   through a composite foreign key that includes `org_id`, so the database
 *   itself guarantees that rows never point across organizations.
 * - Closed sets from `@nightmill/core` are Postgres enums; open sets that
 *   plugins extend (stage names, trackers, artifact kinds) are text.
 * - Nothing cascades on delete. Tickets are closed, not deleted, and the
 *   event log is append-only (enforced by a trigger, see migrations).
 */
import {
  ACTOR_TYPES,
  ARTIFACT_STORAGES,
  type Cause,
  type Feedback,
  GATE_DECISIONS,
  GATE_MODES,
  type Replay,
  RUN_STATUSES,
  TICKET_STATUSES,
} from "@nightmill/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const gateMode = pgEnum("gate_mode", GATE_MODES);
export const gateDecision = pgEnum("gate_decision", GATE_DECISIONS);
export const ticketStatus = pgEnum("ticket_status", TICKET_STATUSES);
export const runStatus = pgEnum("run_status", RUN_STATUSES);
export const actorType = pgEnum("actor_type", ACTOR_TYPES);
export const artifactStorage = pgEnum("artifact_storage", ARTIFACT_STORAGES);

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
/** URL-safe identifier, e.g. `acme` or `checkout-service`. */
const slugCheck = (column: string) => sql.raw(`${column} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`);

export const organizations = pgTable(
  "organizations",
  {
    id: id(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [check("organizations_slug_format", slugCheck("slug"))],
);

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("users_email_lower_key").on(sql`lower(${t.email})`)],
);

/**
 * A user's roles in an organization. Role names are open (custom roles are
 * allowed); what a role may do is decided by policies, not by this table.
 */
export const memberships = pgTable(
  "memberships",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.role] }),
    index("memberships_user_id_idx").on(t.userId),
  ],
);

/** Passwords of local accounts. A user without one cannot log in with a password. */
export const userPasswords = pgTable("user_passwords", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  /** scrypt, with its parameters and salt. */
  hash: text("hash").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Who a user is at an OpenID Connect provider. The address can change there, the subject cannot. */
export const userIdentities = pgTable(
  "user_identities",
  {
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.issuer, t.subject] }),
    unique("user_identities_user_id_issuer_key").on(t.userId, t.issuer),
  ],
);

/** Users an identity provider manages through SCIM; their id is the user's. */
export const scimUsers = pgTable(
  "scim_users",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    externalId: text("external_id"),
    userName: text("user_name").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("scim_users_user_name_lower_key").on(sql`lower(${t.userName})`)],
);

/** Groups the identity provider sends through SCIM; they give roles as `group:<name>`. */
export const scimGroups = pgTable(
  "scim_groups",
  {
    id: id(),
    displayName: text("display_name").notNull(),
    externalId: text("external_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("scim_groups_display_name_key").on(t.displayName)],
);

export const scimGroupMembers = pgTable(
  "scim_group_members",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => scimGroups.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.userId] }),
    index("scim_group_members_user_id_idx").on(t.userId),
  ],
);

/** Logins to the web interface. Deleted on logout and some time after they expire. */
export const sessions = pgTable(
  "sessions",
  {
    /** SHA-256 of the token in the browser's cookie, so that the table gives no access. */
    tokenSha256: text("token_sha256").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** The groups the identity provider sent at this login; for roles in projects. */
    groups: text("groups").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    check("sessions_token_sha256_format", sql`${t.tokenSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Tokens for scripts and CI. They belong to the organization, not to a
 * person, have a role and always expire. Only their SHA-256 is kept.
 */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    name: text("name").notNull(),
    tokenSha256: text("token_sha256").notNull().unique(),
    role: text("role").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /**
     * A personal token, such as of the command line: it acts as this person,
     * with their roles as they are, and goes with their account. Null: the
     * organization's, with `role`.
     */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** The identity provider's groups when the person signed it in, as a session keeps them. */
    groups: text("groups").array().notNull().default(sql`'{}'`),
  },
  (t) => [
    // A name is free again once its token is revoked; personal ones are named per person.
    uniqueIndex("api_tokens_active_name_key")
      .on(t.orgId, t.name)
      .where(sql`${t.revokedAt} is null and ${t.userId} is null`),
    uniqueIndex("api_tokens_active_personal_name_key")
      .on(t.userId, t.name)
      .where(sql`${t.revokedAt} is null and ${t.userId} is not null`),
    check("api_tokens_token_sha256_format", sql`${t.tokenSha256} ~ '^[0-9a-f]{64}$'`),
    check("api_tokens_name_format", sql`${t.name} ~ '^[a-z0-9][a-z0-9._-]{0,62}$'`),
    // `audit`: a token that reads the audit log and nothing else.
    check("api_tokens_role", sql`${t.role} in ('viewer', 'reviewer', 'admin', 'audit')`),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("projects_org_id_slug_key").on(t.orgId, t.slug),
    unique("projects_id_org_id_key").on(t.id, t.orgId),
    check("projects_slug_format", slugCheck("slug")),
  ],
);

/** A Git repository that belongs to a project. One of them holds the `factory.yaml`. */
export const repositories = pgTable(
  "repositories",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    projectId: uuid("project_id").notNull(),
    /** SCM plugin, e.g. `github` or `gitlab`. */
    provider: text("provider").notNull(),
    url: text("url").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    /** Path of the pipeline definition inside the repository; null if this repository has none. */
    factoryPath: text("factory_path"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "repositories_project_fk",
      columns: [t.projectId, t.orgId],
      foreignColumns: [projects.id, projects.orgId],
    }),
    unique("repositories_project_id_url_key").on(t.projectId, t.url),
    uniqueIndex("repositories_one_factory_per_project_key")
      .on(t.projectId)
      .where(sql`${t.factoryPath} is not null`),
  ],
);

export const tickets = pgTable(
  "tickets",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    projectId: uuid("project_id").notNull(),
    /** Tracker plugin the ticket is mirrored from, e.g. `git`, `github`, `jira`. */
    tracker: text("tracker").notNull(),
    /** The ticket's id in its tracker, e.g. `42` or `PROJ-123`. */
    externalId: text("external_id").notNull(),
    externalUrl: text("external_url"),
    title: text("title").notNull(),
    /** As the tracker had them when it last reported the ticket. */
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    status: ticketStatus("status").notNull().default("open"),
    /** Name of the stage from `factory.yaml` the ticket is in; null before the first stage. */
    currentStage: text("current_stage"),
    /** Name of the task from `factory.yaml` that made the ticket; null for a tracker's. */
    task: text("task"),
    /** The event that made the task start, see `Cause` in `@nightmill/core`; null for a schedule or a human. */
    cause: jsonb("cause").$type<Cause>(),
    /** Set if the ticket does a run of another ticket again; see `Replay` in `@nightmill/core`. */
    replay: jsonb("replay").$type<Replay>(),
    /**
     * The flow the project's rules gave the ticket as it started, as
     * `org://<name>@<version>` or `own`; null for the project's default flow.
     */
    flow: text("flow"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "tickets_project_fk",
      columns: [t.projectId, t.orgId],
      foreignColumns: [projects.id, projects.orgId],
    }),
    unique("tickets_project_id_tracker_external_id_key").on(t.projectId, t.tracker, t.externalId),
    unique("tickets_id_org_id_key").on(t.id, t.orgId),
    index("tickets_org_id_status_idx").on(t.orgId, t.status),
    index("tickets_project_id_task_idx").on(t.projectId, t.task).where(sql`${t.task} is not null`),
    index("tickets_project_id_replay_idx")
      .on(t.projectId, t.createdAt)
      .where(sql`${t.replay} is not null`),
  ],
);

/** What an agent was told, so that its run can be repeated. */
export interface RunInput {
  /** What comes before the stage's instructions, such as the ticket. Empty for a task. */
  assignment: string;
  instructions: string;
  /** What comes after them. */
  notes: string;
  feedback: Feedback[];
  /** The branch the run got to merge, to resolve conflicts with it. */
  target?: {
    branch: string;
    sha: string;
    /** The project's other repository the branch is in, if not its own. */
    repository?: string;
  };
  /** The commit of each of the project's other repositories the run may change, by name. */
  repositories?: Record<string, string>;
  /** The agent may ask before it works. */
  ask?: true;
  /** The agent may propose follow-ups: work it noticed but left alone. */
  propose?: true;
}

/** Tasks of `factory.yaml` nightmill keeps an eye on. What they do is not stored. */
export const tasks = pgTable(
  "tasks",
  {
    orgId: uuid("org_id").notNull(),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    /** Until when the task's schedule was looked at: what was due before is dealt with. */
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    /** What was there already: the default branch's commit (`sha`), the `tags` or open `changes`. */
    seen: jsonb("seen")
      .$type<{ sha?: string; tags?: string[]; changes?: string[] }>()
      .notNull()
      .default({}),
    /** Why nightmill cannot tell whether the task is due, such as a missing permission. */
    problem: text("problem"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.name] }),
    foreignKey({
      name: "tasks_project_fk",
      columns: [t.projectId, t.orgId],
      foreignColumns: [projects.id, projects.orgId],
    }),
  ],
);

/** One execution of a stage for a ticket. A retry or replay is a new run with the next attempt number. */
export const runs = pgTable(
  "runs",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    stage: text("stage").notNull(),
    attempt: integer("attempt").notNull(),
    status: runStatus("status").notNull().default("queued"),
    /** Agent runtime plugin, e.g. `claude-code` or `opencode`. Null for stages without an agent. */
    agentRuntime: text("agent_runtime"),
    model: text("model"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    /** Cost in millionths of a US dollar, to stay exact without floating point. */
    costMicrousd: bigint("cost_microusd", { mode: "number" }).notNull().default(0),
    /** Commit the run started from; its result must build on it. */
    baseCommit: text("base_commit"),
    /** Commit the run produced, once its result is taken in. */
    resultCommit: text("result_commit"),
    /** Null for commands, agent reviews, and runs from before nightmill kept it. */
    input: jsonb("input").$type<RunInput>(),
    /** Location of the full run log, such as `file:<run id>.ndjson`. */
    logUri: text("log_uri"),
    /**
     * Videos and pictures a command recorded; null if it recorded none, or once
     * they are gone. `stored`: its name in the storage for recordings; without
     * it, the file is in the git copy.
     */
    recordings: jsonb("recordings").$type<{ path: string; bytes: number; stored?: string }[]>(),
    /** How the project worked as the run started, with the organization's rules: for evidence. */
    policy: jsonb("policy"),
    /** The model it replaced, because that model's provider failed the try before. */
    failoverFrom: text("failover_from"),
    /**
     * A deployment the repository's CI/CD does: the pipeline nightmill started,
     * by the host's id, its page, and where it ran.
     */
    pipeline: jsonb("pipeline").$type<{ id: string; url: string; ref: string; commit: string }>(),
    /**
     * A stage that asked another system: the host it called, when, and until
     * when it waits for the answer. Set once the request went out.
     */
    external: jsonb("external").$type<{ host: string; sentAt: string; answerBy: string }>(),
    /** When the recordings go: set once the ticket is over, or a later run of the stage records. */
    recordingsExpireAt: timestamp("recordings_expire_at", { withTimezone: true }),
    error: text("error"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "runs_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    unique("runs_ticket_id_stage_attempt_key").on(t.ticketId, t.stage, t.attempt),
    unique("runs_id_ticket_id_org_id_key").on(t.id, t.ticketId, t.orgId),
    index("runs_org_id_status_idx").on(t.orgId, t.status),
    index("runs_recordings_expire_at_idx")
      .on(t.recordingsExpireAt)
      .where(sql`${t.recordingsExpireAt} is not null`),
    check("runs_attempt_positive", sql`${t.attempt} >= 1`),
    check(
      "runs_usage_non_negative",
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.costMicrousd} >= 0`,
    ),
    check(
      "runs_finished_after_started",
      sql`${t.finishedAt} is null or ${t.startedAt} is null or ${t.finishedAt} >= ${t.startedAt}`,
    ),
  ],
);

/**
 * Work an agent noticed on a ticket but left alone, as out of scope: proposed
 * to people, who start it as a ticket of the project's follow-up task, or dismiss it.
 */
export const followUps = pgTable(
  "follow_ups",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    /** The ticket whose agent proposed it. */
    ticketId: uuid("ticket_id").notNull(),
    runId: uuid("run_id").notNull(),
    title: text("title").notNull(),
    /** Why, and what to do, as the agent wrote it. */
    body: text("body").notNull(),
    /** `proposed`, `started` or `dismissed`. */
    status: text("status").notNull().default("proposed"),
    decidedBy: uuid("decided_by").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** The ticket it became. */
    startedTicketId: uuid("started_ticket_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "follow_ups_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    foreignKey({
      name: "follow_ups_run_fk",
      columns: [t.runId, t.ticketId, t.orgId],
      foreignColumns: [runs.id, runs.ticketId, runs.orgId],
    }),
    foreignKey({
      name: "follow_ups_started_ticket_fk",
      columns: [t.startedTicketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    // The same proposal again, from another attempt, is not a new one.
    uniqueIndex("follow_ups_ticket_title_key").on(t.ticketId, sql`lower(${t.title})`),
    index("follow_ups_org_id_status_idx").on(t.orgId, t.status),
    check("follow_ups_status", sql`${t.status} in ('proposed', 'started', 'dismissed')`),
  ],
);

/**
 * The flow a ticket keeps from its start: the way between its stages, as it
 * was when the ticket was imported. Later changes to the project's stages
 * reach only tickets that start after them. Written once, never changed.
 */
export const ticketFlows = pgTable(
  "ticket_flows",
  {
    ticketId: uuid("ticket_id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    /** A `FlowGraph` of `@nightmill/core`: its stages and the edges between them. */
    flow: jsonb("flow").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "ticket_flows_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
  ],
);

/**
 * Append-only history of a ticket: every state change, run, gate decision and
 * comment. Audit, crash recovery and reporting all read from here. Rows cannot
 * be updated or deleted.
 */
export const ticketEvents = pgTable(
  "ticket_events",
  {
    /** Monotonic, so events of a ticket can be read in order. */
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    orgId: uuid("org_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    /** Dotted event name, e.g. `ticket.imported`, `run.finished`, `gate.decided`. */
    type: text("type").notNull(),
    stage: text("stage"),
    runId: uuid("run_id"),
    actorType: actorType("actor_type").notNull(),
    /** User id for `user`, run id for `agent`, component name for `system`. */
    actorId: text("actor_id"),
    payload: jsonb("payload").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "ticket_events_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    foreignKey({
      name: "ticket_events_run_fk",
      columns: [t.runId, t.ticketId, t.orgId],
      foreignColumns: [runs.id, runs.ticketId, runs.orgId],
    }),
    index("ticket_events_ticket_id_id_idx").on(t.ticketId, t.id),
    check("ticket_events_type_format", sql`${t.type} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$'`),
  ],
);

export const gateDecisions = pgTable(
  "gate_decisions",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    /** The run whose result was decided on; null for `manual` stages, which have no run. */
    runId: uuid("run_id"),
    stage: text("stage").notNull(),
    mode: gateMode("mode").notNull(),
    decision: gateDecision("decision").notNull(),
    /** Null exactly when the gate is `auto` and nightmill decided. */
    decidedByUserId: uuid("decided_by_user_id").references(() => users.id),
    comment: text("comment"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "gate_decisions_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    foreignKey({
      name: "gate_decisions_run_fk",
      columns: [t.runId, t.ticketId, t.orgId],
      foreignColumns: [runs.id, runs.ticketId, runs.orgId],
    }),
    index("gate_decisions_ticket_id_idx").on(t.ticketId),
    check(
      "gate_decisions_decider_matches_mode",
      sql`(${t.mode} = 'auto') = (${t.decidedByUserId} is null)`,
    ),
  ],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: id(),
    orgId: uuid("org_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    runId: uuid("run_id"),
    /** See `ARTIFACT_KINDS` in `@nightmill/core`; plugins may add kinds. */
    kind: text("kind").notNull(),
    storage: artifactStorage("storage").notNull(),
    /** `repo`: path and commit, e.g. `docs/adr/0007.md@<sha>`. `object`: object key. */
    location: text("location").notNull(),
    /** Hex SHA-256 of the content, to detect changes and verify downloads. */
    contentSha256: text("content_sha256"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "artifacts_ticket_fk",
      columns: [t.ticketId, t.orgId],
      foreignColumns: [tickets.id, tickets.orgId],
    }),
    foreignKey({
      name: "artifacts_run_fk",
      columns: [t.runId, t.ticketId, t.orgId],
      foreignColumns: [runs.id, runs.ticketId, runs.orgId],
    }),
    index("artifacts_ticket_id_idx").on(t.ticketId),
    check(
      "artifacts_content_sha256_format",
      sql`${t.contentSha256} is null or ${t.contentSha256} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

/**
 * The instance's settings, one row per version; the last one counts. What
 * `nightmill.yaml` sets wins over them. Rows are never changed, so the table is
 * also the record of who changed what.
 */
export const settingsVersions = pgTable(
  "settings_versions",
  {
    version: integer("version").primaryKey(),
    /** The settings keys of `nightmill.yaml`, as JSON. */
    document: jsonb("document").notNull(),
    /** Who wrote it, if a person in the web interface; otherwise `authorName` says what. */
    authorId: uuid("author_id").references(() => users.id),
    authorName: text("author_name").notNull(),
    comment: text("comment").notNull().default(""),
    createdAt: createdAt(),
  },
  () => [check("settings_versions_version_positive", sql`version > 0`)],
);

/**
 * Secrets set in nightmill, such as a GitHub App's key, encrypted with a key
 * that is not in the database (AES-256-GCM, bound to the name). A file of the
 * same name in the secrets directory wins over them.
 */
export const secrets = pgTable(
  "secrets",
  {
    /** As the file would be named: `<plugin>_<name>`. */
    name: text("name").primaryKey(),
    /** Base64, like the next. */
    nonce: text("nonce").notNull(),
    /** With the authentication tag at its end. */
    ciphertext: text("ciphertext").notNull(),
    updatedById: uuid("updated_by_id").references(() => users.id),
    updatedByName: text("updated_by_name").notNull(),
    updatedAt: updatedAt(),
  },
  () => [check("secrets_name_format", sql`name ~ '^[a-z0-9]+(_[a-z0-9]+)+$'`)],
);

/**
 * What administrators and the setup did to nightmill: accounts, settings,
 * secrets, connections. Append-only, like `ticket_events`; never a secret's
 * value or a password.
 */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /** The person, if one did it in the web interface. */
    actorId: uuid("actor_id").references(() => users.id),
    /** Their e-mail address, or what did it: `the command line`, `the setup code`, `the identity provider`. */
    actorName: text("actor_name").notNull(),
    /** Dotted, e.g. `user.added`, `settings.stored`, `secret.removed`. */
    action: text("action").notNull(),
    /** What it was done to: an e-mail address, a secret's name, a version. */
    subject: text("subject"),
    details: jsonb("details").notNull().default({}),
    createdAt: createdAt(),
    /**
     * Its place in the hash chain, and the chain's hash up to it: SHA-256 over
     * the hash before it and this entry (`nightmill_audit_digest`). A trigger
     * sets both; a row changed, removed or put in shows as a broken chain.
     */
    seq: bigint("seq", { mode: "number" }).notNull().unique(),
    hash: text("hash").notNull(),
  },
  (t) => [
    check(
      "audit_events_action_format",
      sql`${t.action} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$'`,
    ),
  ],
);

/** How far each target of `audit.forward` got: the audit log goes out in the order of its chain. */
export const auditForwarding = pgTable("audit_forwarding", {
  /** The target's name in `audit.forward`. */
  name: text("name").primaryKey(),
  /** The last entry it took; 0: none yet. */
  seq: bigint("seq", { mode: "number" }).notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  failedAt: timestamp("failed_at", { withTimezone: true }),
  /** Why the last try failed, without the address; null once one works again. */
  error: text("error"),
});

/**
 * Emergency stops an administrator set: while one covers a project, no run of
 * it starts, and those that ran were stopped. `name` is empty for the instance.
 */
export const stops = pgTable(
  "stops",
  {
    scope: text("scope").notNull(),
    name: text("name").notNull().default(""),
    reason: text("reason").notNull(),
    stoppedById: uuid("stopped_by_id").references(() => users.id, { onDelete: "set null" }),
    /** Their e-mail address, or `the command line`. */
    stoppedByName: text("stopped_by_name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.name] }),
    check("stops_scope", sql`${t.scope} in ('instance', 'group', 'project')`),
    check("stops_instance_unnamed", sql`(${t.scope} = 'instance') = (${t.name} = '')`),
  ],
);

/**
 * The budget alerts sent: each alert of a budget once in each day or month,
 * so the channels hear of it once.
 */
export const budgetAlerts = pgTable(
  "budget_alerts",
  {
    /**
     * The project's slug, `group <name>` or `all projects`; for unusual costs
     * (percent 0) `unusual ticket <id>` (once ever: period start at the epoch)
     * or `unusual day <slug>`.
     */
    scope: text("scope").notNull(),
    period: text("period").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    percent: integer("percent").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.period, t.periodStart, t.percent] }),
    check("budget_alerts_period", sql`${t.period} in ('day', 'month')`),
  ],
);

/**
 * The guided setup of the instance: what the administrators answered, and
 * whether they finished it. One row: settings are the instance's too.
 */
export const onboarding = pgTable(
  "onboarding",
  {
    id: integer("id").primaryKey().default(1),
    answers: jsonb("answers").$type<Record<string, unknown>>().notNull().default({}),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: updatedAt(),
  },
  (t) => [check("onboarding_one_row", sql`${t.id} = 1`)],
);

/**
 * Merged changes that turned out to fail after the merge: reverted on their
 * target branch, which nightmill finds by itself, or reported by a person.
 * One per ticket; a dismissed one stays, so that a revert is not found again.
 */
export const changeFailures = pgTable(
  "change_failures",
  {
    ticketId: uuid("ticket_id")
      .primaryKey()
      .references(() => tickets.id, { onDelete: "cascade" }),
    orgId: uuid("org_id").notNull(),
    /** `revert`: a commit reverted it; `person`: someone reported it. */
    source: text("source").notNull(),
    /** For a revert: the commit that reverted it, and the repository's name (empty: the project's own). */
    commit: text("commit"),
    repository: text("repository"),
    reason: text("reason").notNull(),
    reportedBy: uuid("reported_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    /** Not a failure after all, as an administrator said; it no longer counts. */
    dismissedBy: uuid("dismissed_by").references(() => users.id, { onDelete: "set null" }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (t) => [
    index("change_failures_org").on(t.orgId),
    check("change_failures_source", sql`${t.source} in ('revert', 'person')`),
  ],
);

/** Where the search for reverts got to on each repository's default branch. */
export const revertScans = pgTable("revert_scans", {
  /** `<host>/<path>` of the repository. */
  repository: text("repository").primaryKey(),
  /** The last commit of the default branch that was looked at. */
  sha: text("sha").notNull(),
  scannedAt: updatedAt(),
});

/**
 * A project whose autonomy nightmill tightened, because its changes failed or
 * came back too often: it approves less risk by itself, and does not merge by
 * itself, until an administrator restores it.
 */
export const projectAutonomy = pgTable("project_autonomy", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  orgId: uuid("org_id").notNull(),
  /** Set while tightened; why, in a sentence with the figures. */
  tightenedAt: timestamp("tightened_at", { withTimezone: true }),
  reason: text("reason"),
  /** The last restore: tickets merged before it no longer count. */
  restoredAt: timestamp("restored_at", { withTimezone: true }),
  restoredBy: uuid("restored_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
});

/**
 * The job workers of the running server processes, with their last sign of
 * life. Any process gives the jobs of a worker that went quiet to another
 * one, so that several servers can share the work and one may die.
 */
export const serverWorkers = pgTable("server_workers", {
  workerId: text("worker_id").primaryKey(),
  /** The process's host name, for operators. */
  instance: text("instance").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Command lines being signed in through the browser, for ten minutes each.
 * Here, not in one server's memory, so that the person may confirm on one
 * server and the command line pick up its token from another. The token is
 * made only then: what is kept here is no secret.
 */
export const cliLogins = pgTable("cli_logins", {
  id: text("id").primaryKey(),
  /** SHA-256 of what only the command line knows. */
  secretSha256: text("secret_sha256").notNull(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** `approved` or `denied`, once the person decided. */
  outcome: text("outcome"),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "cascade" }),
  /** The groups the identity provider gave the person at their login. */
  approvedGroups: text("approved_groups").array(),
});

/**
 * Apps that signed up to act for people through OAuth, such as Claude Code or
 * ChatGPT connecting to nightmill's MCP server (RFC 7591). Anyone may sign an
 * app up; it acts for nobody until a person allows it, each time.
 */
export const oauthClients = pgTable("oauth_clients", {
  id: text("id").primaryKey(),
  /** What the app calls itself: shown, never trusted. */
  name: text("name").notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  address: text("address").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** When a person last allowed it; apps nobody allowed are swept. */
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/**
 * Asking a person to let an app act for them (OAuth's authorization code
 * flow, with PKCE): pending until they decide, then the code, used once.
 */
export const oauthRequests = pgTable("oauth_requests", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  /** SHA-256 of the verifier, base64url (`S256`). */
  codeChallenge: text("code_challenge").notNull(),
  state: text("state"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** SHA-256 of the code, once the person allowed it. */
  codeSha256: text("code_sha256").unique(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "cascade" }),
  /** The groups the identity provider gave the person at their login. */
  approvedGroups: text("approved_groups").array(),
});

/**
 * Code hosts and trackers that said nightmill asks too often: until when
 * every server leaves them alone.
 */
export const hostPauses = pgTable("host_pauses", {
  host: text("host").primaryKey(),
  until: timestamp("until", { withTimezone: true }).notNull(),
  /** When the last pause began: for an hour after, nightmill looks less often. */
  since: timestamp("since", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Why nightmill cannot read a project's tickets, since when: set when its
 * tracker fails, removed when it answers again. The web interface shows it.
 */
export const projectProblems = pgTable("project_problems", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  since: timestamp("since", { withTimezone: true }).notNull().defaultNow(),
  lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
});

/** When the factory last did periodic work, such as looking at a project in full, on any server. */
export const factoryMarks = pgTable("factory_marks", {
  key: text("key").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull(),
});

/**
 * Where a person gets Web Push messages, such as on their phone: one row per
 * browser that allowed them. The keys only encrypt what is sent; the push
 * service of the browser's maker delivers it.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The push service's address for this browser; only well-known services are accepted. */
    endpoint: text("endpoint").notNull(),
    /** The browser's public key (P-256) and its secret, both base64url. */
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** What the person sees it as, such as "iPhone · Safari". */
    label: text("label").notNull(),
    createdAt: createdAt(),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("push_subscriptions_endpoint_key").on(t.endpoint)],
);

/**
 * A ticket a person put aside in Needs you until a time: only while it waits
 * as it did then, since `since`. Once it waits for something else, it shows again.
 */
export const ticketSnoozes = pgTable(
  "ticket_snoozes",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /** Since when the ticket waited as it did when it was put aside. */
    since: timestamp("since", { withTimezone: true }).notNull(),
    until: timestamp("until", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.ticketId] })],
);

/**
 * A stage pack as nightmill read it from git: the commit its ref named, and
 * the stages and flows in it. A tag or commit is read once; the settings
 * name which ref of a pack counts.
 */
export const stagePacks = pgTable(
  "stage_packs",
  {
    /** Such as `github.com/acme/nightmill-stages`. */
    repository: text("repository").notNull(),
    /** The tag or commit the settings name. */
    ref: text("ref").notNull(),
    commit: text("commit").notNull(),
    /** `{ stages: { <name>: stage }, flows: { <name>: flow } }`, as the files say. */
    content: jsonb("content").notNull().$type<{
      stages: Record<string, Record<string, unknown>>;
      flows: Record<string, Record<string, unknown>>;
    }>(),
    readAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.repository, t.ref] })],
);
