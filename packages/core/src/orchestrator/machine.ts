/**
 * The orchestrator's rules: how a ticket moves through the stages of its
 * pipeline. A pure function from state and event to the next state and the
 * commands to carry out, without I/O, clocks or ids, so that every transition
 * is easy to test and to replay from the ticket's history.
 *
 * A stage goes through phases:
 *
 * - `running`: a run of the stage is queued or executing.
 * - `publishing`: the run's work is pushed and its change request opened or updated.
 * - `reviewing`: an agent reviews what was published, if the stage asks for that.
 * - `assessing`: an agent rates how risky it is, if the project asks for that.
 * - `gate`: waiting for the gate's decision; nightmill decides at once if the gate is
 *   `auto` or the risk is low enough, as the project's `risk` settings say.
 * - `merging`: all gates passed without a human, and nightmill merges the change once
 *   its checks have passed.
 * - `manual`: a human does the stage.
 * - `blocked`: something failed and a human has to look (retry or cancel).
 *
 * A rejected gate sends the stage back with the review comments, on the same
 * branch and change request, up to `maxReworkRounds` times.
 *
 * If a change nightmill is merging conflicts with its target branch, the stage
 * runs again to merge that branch and resolve the conflicts, up to
 * `maxConflictRounds` times. The result is published, reviewed and rated like
 * any other work, so it is merged by itself only if its risk is still low enough.
 */

import type { TicketStatus } from "../domain.js";
import { assessName, type FactoryConfig, reviewName, type Stage } from "../factory/config.js";
import { atMost, type Risk } from "../factory/risk.js";

/** A review comment to address, as the tracker or the SCM host reports it. */
export interface Feedback {
  author: string;
  body: string;
  path?: string;
  line?: number;
}

export const STAGE_PHASES = [
  "running",
  "publishing",
  "reviewing",
  "assessing",
  "gate",
  "merging",
  "manual",
  "blocked",
] as const;
export type StagePhase = (typeof STAGE_PHASES)[number];

export interface TicketState {
  status: TicketStatus;
  /** The current stage; unset before the first and after the last. */
  stage?: string;
  phase?: StagePhase;
  /**
   * Number of the current run of the stage, from 1. It keeps counting across
   * rework rounds, so every run of a stage has its own number.
   */
  attempt: number;
  /** Runs in the current round: since the stage was entered or sent back. */
  tries: number;
  /** Times the current stage was sent back by its gate. */
  rework: number;
  /** Times an agent review sent the work back since a human last did. */
  reviews?: number;
  /** Times the stage ran again to resolve merge conflicts. */
  conflicts?: number;
  /** In a round that resolves merge conflicts: the branch its runs merge. */
  target?: string;
  /** What the gate or the agent review asked to change in this round; every run of the round gets it. */
  feedback?: Feedback[];
  /** How risky the published work is. */
  risk?: Risk;
  /** The change request is someone else's: merging it is up to them. */
  theirs?: true;
  /** Why the ticket waits or stopped, for humans. */
  reason?: string;
  /** In `blocked`: the phase that failed, which a retry repeats. */
  failed?: "running" | "publishing";
  /** In `blocked`: nothing failed, the run only has to wait. nightmill retries it by itself. */
  held?: true;
}

export const INITIAL_STATE: TicketState = { status: "open", attempt: 0, tries: 0, rework: 0 };

/** Something the ticket asks for, and whether the reviewing agent found it done. */
export interface Criterion {
  text: string;
  met: "yes" | "no" | "unclear";
  /** How it knows. */
  evidence: string;
  path?: string;
  line?: number;
}

/** Where a stage's work was published: the change request and the commit pushed. */
export interface PublishedChange {
  id: string;
  url: string;
  sha: string;
  /** The commit the change request started from. */
  base?: string;
}

/** How much a change request changes in all. */
export interface ChangeSize {
  files: number;
  added: number;
  deleted: number;
}

/** Identifies a run, so that events of an earlier run are recognized as stale. */
export interface RunRef {
  stage: string;
  attempt: number;
}

export type TicketEvent =
  | { type: "ticket.imported" }
  /** `unchanged`: there was nothing to do, so there is nothing to publish or decide either. */
  | ({
      type: "run.succeeded";
      summary?: string;
      unchanged?: true;
      /** Of an agent review: what it decided. */
      review?: { approved: boolean; feedback: Feedback[]; criteria?: Criterion[] };
      /** Of a run that rates the risk: the result. */
      risk?: Risk;
    } & RunRef)
  | ({ type: "run.failed"; reason: string } & RunRef)
  /** The run may not start for now, such as when the project's budget is used up. */
  | ({ type: "run.held"; reason: string } & RunRef)
  | ({
      type: "change.published";
      change?: PublishedChange;
      risk?: Risk;
      size?: ChangeSize;
      /** It was there before, for a task to work on. */
      theirs?: true;
    } & RunRef)
  | ({ type: "change.publish_failed"; reason: string } & RunRef)
  | { type: "gate.decided"; stage: string; decision: "approved" | "rejected"; feedback: Feedback[] }
  /** The change request was merged: the work is accepted as it is. */
  | { type: "change.merged" }
  /**
   * nightmill cannot merge it by itself. With `conflict`, it conflicts with
   * `target`, the branch it is to be merged into, and the stage may resolve that;
   * otherwise a human has to look.
   */
  | { type: "change.merge_failed"; reason: string; conflict?: { target: string } }
  /** The change request was closed without merging. */
  | { type: "change.closed" }
  /** A human asks to try the blocked stage again. */
  | { type: "ticket.retried" }
  | { type: "ticket.cancelled" };

export type Command =
  /** `target`: the branch the run gets to merge, as the feedback asks. */
  | ({ type: "start-run"; feedback: Feedback[]; target?: string } & RunRef)
  | ({ type: "cancel-run" } & RunRef)
  /** Push the run's branch and open or update the change request. */
  | ({ type: "publish" } & RunRef)
  /** Tell the tracker where the ticket stands. */
  | { type: "report"; status: TicketStatus; stage?: string };

export interface OrchestratorOptions {
  /** Runs per round before the stage is blocked; a retry by a human grants one more. */
  maxAttempts: number;
  /** Times a gate may send a stage back before a human has to step in. */
  maxReworkRounds: number;
  /** Times the stage may run again to resolve merge conflicts before a human has to; 0 never. */
  maxConflictRounds?: number;
}

export const DEFAULT_OPTIONS: OrchestratorOptions = {
  maxAttempts: 2,
  maxReworkRounds: 3,
  maxConflictRounds: 2,
};

/** The tag under which a run that resolves conflicts finds `target`. */
export function conflictTag(target: string): string {
  return `nightmill/target/${target}`;
}

/** What a run is told when its change conflicts with `target`. */
export function conflictFeedback(target: string): Feedback {
  const tag = conflictTag(target);
  return {
    author: "nightmill",
    body: [
      `Your work was approved, but it cannot be merged: it conflicts with changes on \`${target}\`, the branch it is to be merged into. Your workspace has that branch as the tag \`${tag}\`.`,
      "",
      `Merge it into your branch with \`git merge ${tag}\` and resolve every conflict so that both the changes on \`${target}\` and yours keep working. Then run the tests and commit the merge. Do not rebase or rewrite the commits that are there, and change nothing the merge does not need: the result is rated again before it is merged.`,
    ].join("\n"),
  };
}

/** The start of a run, with the branch it merges if its round resolves conflicts. */
function startRun(
  state: TicketState,
  stage: string,
  attempt: number,
  feedback: Feedback[],
): Command {
  const { target } = state;
  return { type: "start-run", stage, attempt, feedback, ...(target !== undefined && { target }) };
}

export interface Transition {
  state: TicketState;
  commands: Command[];
  /** Set when the event does not apply in this state; nothing changes then. */
  ignored?: string;
}

const PHASE_STATUS: Record<StagePhase, TicketStatus> = {
  running: "running",
  publishing: "running",
  reviewing: "running",
  assessing: "running",
  merging: "running",
  gate: "waiting",
  manual: "waiting",
  blocked: "waiting",
};

function ignore(state: TicketState, why: string): Transition {
  return { state, commands: [], ignored: why };
}

/** Reviews are numbered like the runs they look at. */
function isReview(state: TicketState, ref: RunRef): boolean {
  return (
    state.phase === "reviewing" &&
    ref.stage === reviewName(state.stage ?? "") &&
    ref.attempt === state.attempt
  );
}

/** So are the runs that rate the risk. */
function isAssessment(state: TicketState, ref: RunRef): boolean {
  return (
    state.phase === "assessing" &&
    ref.stage === assessName(state.stage ?? "") &&
    ref.attempt === state.attempt
  );
}

function isCurrent(state: TicketState, ref: RunRef): boolean {
  return ref.stage === state.stage && ref.attempt === state.attempt;
}

/** Builds the transition and reports progress if status or stage changed. */
function to(before: TicketState, after: TicketState, commands: Command[]): Transition {
  const changed = before.status !== after.status || before.stage !== after.stage;
  const report: Command[] = changed
    ? [
        {
          type: "report",
          status: after.status,
          ...(after.stage === undefined ? {} : { stage: after.stage }),
        },
      ]
    : [];
  return { state: after, commands: [...commands, ...report] };
}

function inPhase(stage: string, phase: StagePhase, extra: Partial<TicketState>): TicketState {
  return { attempt: 0, tries: 0, rework: 0, ...extra, stage, phase, status: PHASE_STATUS[phase] };
}

/** What stays the same within a round, however often a run or publication is tried. */
function round({
  attempt,
  tries,
  rework,
  reviews,
  conflicts,
  target,
  feedback,
}: TicketState): Partial<TicketState> {
  return {
    attempt,
    tries,
    rework,
    ...(reviews === undefined ? {} : { reviews }),
    ...(conflicts === undefined ? {} : { conflicts }),
    ...(target === undefined ? {} : { target }),
    ...(feedback === undefined ? {} : { feedback }),
  };
}

function blocked(
  state: TicketState,
  failed: "running" | "publishing",
  reason: string,
): TicketState {
  const { stage } = state;
  return { ...inPhase(stage as string, "blocked", round(state)), reason, failed };
}

/** Starts a stage from scratch, or again for rework. */
function enter(
  before: TicketState,
  stage: Stage,
  rework: number,
  feedback: Feedback[],
): Transition {
  switch (stage.kind) {
    case "command":
    case "agent": {
      // Rework continues the stage's numbering: events of earlier runs stay stale.
      const attempt = (before.stage === stage.name ? before.attempt : 0) + 1;
      const after = inPhase(stage.name, "running", {
        attempt,
        tries: 1,
        rework,
        ...(feedback.length === 0 ? {} : { feedback }),
      });
      return to(before, after, [{ type: "start-run", stage: stage.name, attempt, feedback }]);
    }
    case "manual":
      return to(before, inPhase(stage.name, "manual", { rework }), []);
    case "tests":
    case "deploy": {
      // Not automated yet: a human does them and approves.
      const reason = `${stage.kind} stages are done by a human for now`;
      return to(before, { ...inPhase(stage.name, "manual", {}), reason }, []);
    }
  }
}

/** The stage after the current one, or the end of the pipeline. */
function advance(config: FactoryConfig, before: TicketState): Transition {
  const index = config.stages.findIndex((stage) => stage.name === before.stage);
  const next = config.stages[index + 1];
  if (next === undefined) return to(before, { ...INITIAL_STATE, status: "done" }, []);
  return enter(before, next, 0, []);
}

/** A human decides, also if the gate is `auto`. */
function askHuman(config: FactoryConfig, before: TicketState, reason: string): Transition {
  if (config.unattended) return to(before, { ...INITIAL_STATE, status: "done", reason }, []);
  return to(before, { ...before, phase: "gate", status: "waiting", reason }, []);
}

/** What an agent review decided. */
function reviewed(
  config: FactoryConfig,
  state: TicketState,
  stage: Stage | undefined,
  review: { approved: boolean; feedback: Feedback[] } | undefined,
): Transition {
  if (stage?.kind !== "agent" || review === undefined) {
    return askHuman(config, state, "the agent review left no result");
  }
  if (review.approved) return reachGate(config, state, stage);
  const { feedback } = review;
  const reviews = state.reviews ?? 0;
  if (reviews >= (stage.agentReview?.rounds ?? 0)) {
    return askHuman(config, state, "the agent review still asks for changes");
  }
  const attempt = state.attempt + 1;
  // The rest of the round stays: a review of a merge asks for changes on the same terms.
  const after = inPhase(stage.name, "running", {
    ...round(state),
    attempt,
    tries: 1,
    reviews: reviews + 1,
    feedback,
  });
  return to(state, after, [startRun(after, stage.name, attempt, feedback)]);
}

/** After the work of a stage is done (and published): the gate, once the risk is rated. */
function reachGate(config: FactoryConfig, before: TicketState, stage: Stage): Transition {
  if (stage.kind === "agent" && config.risk?.assess !== undefined) {
    const { attempt } = before;
    return to(before, { ...before, phase: "assessing" }, [
      { type: "start-run", stage: assessName(stage.name), attempt, feedback: [] },
    ]);
  }
  return decideGate(config, before, stage);
}

function decideGate(config: FactoryConfig, before: TicketState, stage: Stage): Transition {
  const { risk: rules } = config;
  const auto = "gate" in stage && stage.gate.mode === "auto";
  if (auto && rules === undefined) return advance(config, before);
  const limit = stage.kind === "agent" && stage.autoApprove !== false && rules?.autoApprove;
  // An `auto` gate is there to let harmless changes pass.
  const upTo = limit && limit !== "none" ? limit : auto ? "low" : undefined;
  if (rules === undefined || upTo === undefined) {
    return to(before, { ...before, phase: "gate", status: "waiting" }, []);
  }
  const { risk } = before;
  if (risk === undefined) return askHuman(config, before, "the risk of this change is not known");
  if (!atMost(risk.level, upTo))
    return askHuman(config, before, `this change is of ${risk.level} risk`);
  const isLast = config.stages.at(-1)?.name === stage.name;
  if (isLast && rules.autoMerge && !before.theirs) {
    return to(before, { ...before, phase: "merging", status: "running" }, []);
  }
  return advance(config, before);
}

/** Decides what an event means for a ticket. Never throws for events that do not apply. */
export function decide(
  config: FactoryConfig,
  state: TicketState,
  event: TicketEvent,
  options: OrchestratorOptions = DEFAULT_OPTIONS,
): Transition {
  if (state.status === "done" || state.status === "cancelled") {
    return ignore(state, `the ticket is ${state.status}`);
  }
  const stage = config.stages.find((candidate) => candidate.name === state.stage);
  const running = (): Command[] => {
    const { stage: name, phase, attempt } = state;
    if (name === undefined) return [];
    const runs = { running: name, reviewing: reviewName(name), assessing: assessName(name) };
    if (phase === undefined || !(phase in runs)) return [];
    return [{ type: "cancel-run", stage: runs[phase as keyof typeof runs], attempt }];
  };

  switch (event.type) {
    case "ticket.imported": {
      if (state.stage !== undefined) return ignore(state, "the ticket has started already");
      const first = config.stages[0];
      if (first === undefined) return ignore(state, "the pipeline has no stages");
      return enter(state, first, 0, []);
    }

    case "run.succeeded": {
      if (isReview(state, event)) return reviewed(config, state, stage, event.review);
      if (isAssessment(state, event)) {
        if (stage === undefined || event.risk === undefined) {
          return askHuman(config, state, "the risk of this change is not known");
        }
        return decideGate(config, { ...state, risk: event.risk }, stage);
      }
      if (state.phase !== "running" || !isCurrent(state, event)) {
        return ignore(state, "not the current run");
      }
      if (event.unchanged) return advance(config, state);
      const after: TicketState = { ...state, phase: "publishing" };
      return to(state, after, [{ type: "publish", stage: event.stage, attempt: event.attempt }]);
    }

    case "run.failed": {
      // A review is a help, not a condition: without one, a human decides.
      if (isReview(state, event)) {
        return askHuman(config, state, `there is no agent review: ${event.reason}`);
      }
      if (isAssessment(state, event)) {
        return askHuman(config, state, `no agent has rated the risk: ${event.reason}`);
      }
      if (state.phase !== "running" || !isCurrent(state, event)) {
        return ignore(state, "not the current run");
      }
      if (config.unattended) {
        return to(state, { ...state, status: "cancelled", reason: event.reason }, []);
      }
      // A command that failed has given its answer; an agent may do better the next time.
      if (state.tries < options.maxAttempts && stage?.kind !== "command") {
        const attempt = state.attempt + 1;
        return to(state, { ...state, attempt, tries: state.tries + 1 }, [
          startRun(state, event.stage, attempt, state.feedback ?? []),
        ]);
      }
      return to(
        state,
        blocked(state, "running", `run ${state.attempt} failed: ${event.reason}`),
        [],
      );
    }

    case "run.held": {
      if (isReview(state, event)) {
        return askHuman(config, state, `there is no agent review: ${event.reason}`);
      }
      if (isAssessment(state, event)) {
        return askHuman(config, state, `no agent has rated the risk: ${event.reason}`);
      }
      if (state.phase !== "running" || !isCurrent(state, event)) {
        return ignore(state, "not the current run");
      }
      // It never started, so it is not one of the round's tries.
      const before = { ...state, tries: Math.max(0, state.tries - 1) };
      return to(state, { ...blocked(before, "running", event.reason), held: true }, []);
    }
    case "change.published": {
      if (state.phase !== "publishing" || !isCurrent(state, event) || stage === undefined) {
        return ignore(state, "not the current publication");
      }
      const published: TicketState = {
        ...state,
        ...(event.risk && { risk: event.risk }),
        ...(event.theirs && { theirs: true }),
      };
      if (stage.kind === "agent" && stage.agentReview !== undefined) {
        const { attempt } = state;
        return to(state, { ...published, phase: "reviewing" }, [
          { type: "start-run", stage: reviewName(stage.name), attempt, feedback: [] },
        ]);
      }
      return reachGate(config, published, stage);
    }

    case "change.publish_failed": {
      if (state.phase !== "publishing" || !isCurrent(state, event)) {
        return ignore(state, "not the current publication");
      }
      return to(state, blocked(state, "publishing", `publishing failed: ${event.reason}`), []);
    }

    case "gate.decided": {
      // Until it is merged, somebody may still object to what nightmill approved.
      const objects = state.phase === "merging" && event.decision === "rejected";
      const waits = state.phase === "gate" || state.phase === "manual" || objects;
      if (event.stage !== state.stage || !waits) {
        return ignore(state, "the stage is not waiting for a decision");
      }
      if (stage === undefined) return ignore(state, "unknown stage");
      if (event.decision === "approved") return advance(config, state);
      if (state.phase === "manual" || stage.kind !== "agent") {
        return ignore(state, "a stage done by a human is not sent back");
      }
      if (state.rework >= options.maxReworkRounds) {
        // Nothing failed to repeat: a human decides, or takes over the change request.
        return askHuman(config, state, `the gate sent the stage back ${state.rework} times`);
      }
      return enter(state, stage, state.rework + 1, event.feedback);
    }

    case "change.merged":
      return to(state, { ...INITIAL_STATE, status: "done" }, running());

    case "change.merge_failed": {
      if (state.phase !== "merging") return ignore(state, "nightmill is not merging it");
      const conflicts = state.conflicts ?? 0;
      const max = options.maxConflictRounds ?? DEFAULT_OPTIONS.maxConflictRounds ?? 0;
      if (event.conflict === undefined || stage?.kind !== "agent") {
        return askHuman(config, state, event.reason);
      }
      if (conflicts >= max) {
        const tried = conflicts === 0 ? "" : `; ${conflicts} runs did not resolve the conflicts`;
        return askHuman(config, state, `${event.reason}${tried}`);
      }
      const { target } = event.conflict;
      const attempt = state.attempt + 1;
      const feedback = [conflictFeedback(target)];
      const after = inPhase(stage.name, "running", {
        ...round(state),
        attempt,
        tries: 1,
        conflicts: conflicts + 1,
        target,
        feedback,
      });
      return to(state, after, [startRun(after, stage.name, attempt, feedback)]);
    }

    case "change.closed":
      return to(
        state,
        { ...state, status: "cancelled", reason: "the change request was closed" },
        running(),
      );

    case "ticket.cancelled":
      return to(state, { ...state, status: "cancelled" }, running());

    case "ticket.retried": {
      if (state.phase !== "blocked" || stage === undefined) {
        return ignore(state, "the ticket is not blocked");
      }
      if (state.failed === "publishing") {
        const after = inPhase(stage.name, "publishing", round(state));
        return to(state, after, [{ type: "publish", stage: stage.name, attempt: state.attempt }]);
      }
      const attempt = state.attempt + 1;
      const again = { ...round(state), attempt, tries: state.tries + 1 };
      return to(state, inPhase(stage.name, "running", again), [
        startRun(state, stage.name, attempt, state.feedback ?? []),
      ]);
    }

    default:
      // Events come from storage and other components: an unknown one must not break a ticket.
      return ignore(state, `unknown event ${String((event as { type?: unknown }).type)}`);
  }
}

/** Replays a ticket's events from the start; events that do not apply are skipped. */
export function replay(
  config: FactoryConfig,
  events: readonly TicketEvent[],
  options: OrchestratorOptions = DEFAULT_OPTIONS,
): TicketState {
  return events.reduce(
    (state, event) => decide(config, state, event, options).state,
    INITIAL_STATE,
  );
}
