/**
 * The shared vocabulary of nightmill. Every term has exactly one meaning,
 * in code, in the UI and in the docs:
 *
 * - Organization: tenant with its own users, roles, principles and model access.
 * - Project: one or more repositories with a `factory.yaml`.
 * - Ticket: a unit of work, mirrored from a tracker.
 * - Stage: a step of the pipeline (agent role, prompt, model, tools, gate).
 * - Gate: the checkpoint after a stage.
 * - Run: one execution of a stage for a ticket.
 * - Artifact: a result of a stage (spec, ADR, plan, diff, test report, ...).
 *
 * Closed sets (which the orchestrator must handle exhaustively) are defined
 * here as const tuples. Open sets that plugins extend, such as stage names,
 * trackers or artifact kinds, are plain strings.
 */

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/** Gate after a stage: continue automatically, wait for a human review, or let a human do the stage. */
export const GATE_MODES = ["auto", "review", "manual"] as const;
export type GateMode = (typeof GATE_MODES)[number];
export const isGateMode = (value: unknown): value is GateMode => isOneOf(GATE_MODES, value);

/**
 * What a gate decides about, for who may decide it: a role decides only the
 * kinds it is given. A gate after a stage that may change code is `code`.
 */
export const GATE_KINDS = [
  "requirements",
  "architecture",
  "code",
  "verification",
  "deploy",
] as const;
export type GateKind = (typeof GATE_KINDS)[number];
export const isGateKind = (value: unknown): value is GateKind => isOneOf(GATE_KINDS, value);

/** Outcome of a gate. A rejection sends the ticket back to the stage, with a comment. */
export const GATE_DECISIONS = ["approved", "rejected"] as const;
export type GateDecision = (typeof GATE_DECISIONS)[number];
export const isGateDecision = (value: unknown): value is GateDecision =>
  isOneOf(GATE_DECISIONS, value);

/**
 * Where a ticket stands overall. The stage it is in is tracked separately.
 *
 * - open: imported, not started yet
 * - running: a run of the current stage is queued or executing
 * - waiting: waiting for a human, at a gate or for an answer
 * - done: all stages passed
 * - cancelled: stopped by a human
 */
export const TICKET_STATUSES = ["open", "running", "waiting", "done", "cancelled"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const isTicketStatus = (value: unknown): value is TicketStatus =>
  isOneOf(TICKET_STATUSES, value);

export const RUN_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const isRunStatus = (value: unknown): value is RunStatus => isOneOf(RUN_STATUSES, value);

/** Who caused something: a person, an agent run, or nightmill itself. */
export const ACTOR_TYPES = ["user", "agent", "system"] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];
export const isActorType = (value: unknown): value is ActorType => isOneOf(ACTOR_TYPES, value);

/** Reviewable artifacts live in the repository; logs and large outputs in object storage. */
export const ARTIFACT_STORAGES = ["repo", "object"] as const;
export type ArtifactStorage = (typeof ARTIFACT_STORAGES)[number];
export const isArtifactStorage = (value: unknown): value is ArtifactStorage =>
  isOneOf(ARTIFACT_STORAGES, value);

/** Artifact kinds nightmill knows. Plugins may add their own. */
export const ARTIFACT_KINDS = [
  "spec",
  "adr",
  "architecture-change",
  "plan",
  "diff",
  "test-report",
  "deployment",
] as const;
export type KnownArtifactKind = (typeof ARTIFACT_KINDS)[number];
