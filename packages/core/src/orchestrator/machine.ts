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
 * - `question`: the agent asked before it did the work; waiting for answers.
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
import type { RuleBreach } from "../factory/architecture-rules.js";
import { BUILTIN_STAGES } from "../factory/builtin-stages.js";
import {
  type ApprovalStage,
  assessName,
  type DeployStage,
  deployName,
  type FactoryConfig,
  type MergeStage,
  type ReviewStage,
  reviewName,
  type Stage,
} from "../factory/config.js";
import { atMost, type Risk } from "../factory/risk.js";
import { type Facts, holds, looksAtRisk } from "../flow/condition.js";
import {
  END,
  earlier,
  type FlowGroup,
  first,
  flowOf,
  groupOf,
  isLast,
  next,
} from "../flow/graph.js";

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
  /** All stages passed, and nightmill does not merge: it waits until a person merges the change request. */
  "merge",
  "question",
  "manual",
  "blocked",
  /** A developer works on the branch by hand; nightmill waits until they give it back. */
  "taken",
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
  /** In such a round: the project's other repository it is in, if not the project's own. */
  targetRepository?: string;
  /** In `question`: what the agent asks. */
  questions?: Question[];
  /** Times the agent of the stage asked since it was entered. */
  asked?: number;
  /** What the gate or the agent review asked to change in this round; every run of the round gets it. */
  feedback?: Feedback[];
  /** How risky the published work is. */
  risk?: Risk;
  /** The change request is someone else's: merging it is up to them. */
  theirs?: true;
  /** The ticket has a change request of its own: it is done once that is merged. */
  published?: true;
  /** Why the ticket waits or stopped, for humans. */
  reason?: string;
  /** In `blocked`: the phase that failed, which a retry repeats. */
  failed?: "running" | "publishing";
  /** In `blocked`: nothing failed, the run only has to wait. nightmill retries it by itself. */
  held?: true;
  /** The last run's number of each stage the ticket left, so that a stage sent back to keeps counting. */
  attempts?: Record<string, number>;
  /** Times failed tests sent the work back to an earlier stage. */
  tested?: number;
  /** In a deploy stage: the environment it deploys to, or waits at the gate of. */
  environment?: string;
  /** A human approved the work published last: then a human merges it, too. */
  approved?: true;
  /** In `taken`: who works on the branch. */
  takenBy?: string;
  /** Everyone who took the ticket over: at an approval stage of four eyes, they do not count. */
  authors?: string[];
  /** At an approval stage that more people approve: who approved so far. */
  approvedBy?: string[];
  /** Its change request is merged, at a `merge` stage or before it: what follows runs after the merge. */
  merged?: true;
  /** Times the agent ran again to resolve conflicts a `merge` stage met. */
  mergeConflicts?: number;
  /** Times each `review` stage sent the work back, by its name. */
  sentBack?: Record<string, number>;
  /** The ticket's labels, as the tracker had them when it last told nightmill. */
  labels?: string[];
  /** The files the ticket changed, for stages' conditions; left out when there are too many. */
  paths?: string[];
  /** It changed more files than nightmill keeps: conditions on them are not known. */
  manyPaths?: true;
  /** The stages its conditions left out, with why. */
  skipped?: Record<string, string>;
  /** In a group of stages side by side: the group's node in the flow. */
  group?: string;
  /** In such a group: the run of each of its stages, and whether it passed or failed. */
  alongside?: Record<string, { attempt: number; passed?: true; failed?: true; held?: true }>;
}

/** The most changed files a ticket's state keeps for conditions. */
export const MAX_PATHS = 100;

export const INITIAL_STATE: TicketState = { status: "open", attempt: 0, tries: 0, rework: 0 };

/** Something the ticket asks for, and whether the reviewing agent found it done. */
export interface Criterion {
  text: string;
  met: "yes" | "no" | "unclear";
  /** How it knows. */
  evidence: string;
  path?: string;
  line?: number;
  /** The tests that check it, as `<file>: <name>`; none if no test does. */
  tests?: string[];
}

/** What an agent asks before it does the work, with the answers it suggests. */
export interface Question {
  question: string;
  /** Suggested answers; a human may also give another. */
  options: string[];
  /** What the agent would do without an answer. */
  assumption?: string;
}

/** The answer to each question, in their order, as the agent gets it. */
export function answersFeedback(
  questions: readonly Question[],
  answers: readonly string[],
  author: string,
): Feedback[] {
  return questions.map((question, index) => ({
    author,
    body: `You asked: ${question.question}\n\nAnswer: ${answers[index]?.trim() || "(no answer: decide yourself)"}`,
  }));
}

/** What the agent of the stage gets when a developer gives the ticket back. */
export function givenBackFeedback(author: string, message: string): Feedback[] {
  const said = message.trim();
  return [
    {
      author,
      body: `${author} took the ticket over and worked on the branch by hand. The branch has their commits now: go on from it as it is, and keep what they changed unless they say otherwise.${said === "" ? " They left no comment: check whether the ticket is done, and finish it if not." : `\n\nThey say: ${said}`}`,
    },
  ];
}

/** Where a stage's work was published: the change request and the commit pushed. */
export interface PublishedChange {
  id: string;
  url: string;
  sha: string;
  /** The branch it is on, where it was published. */
  branch?: string;
  /** The commit the change request started from. */
  base?: string;
  /** Its change requests in the project's other repositories, merged together with it. */
  related?: RelatedChange[];
}

/** A change request of a ticket in one of the project's other repositories. */
export interface RelatedChange {
  /** The repository's name in the project's settings. */
  name: string;
  id: string;
  url: string;
  sha: string;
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
  /** `labels`: the tracker's, for stages' conditions. */
  | { type: "ticket.imported"; labels?: string[] }
  /** `unchanged`: there was nothing to do, so there is nothing to publish or decide either. */
  | ({
      type: "run.succeeded";
      summary?: string;
      unchanged?: true;
      /** Of an agent review: what it decided. */
      review?: {
        approved: boolean;
        feedback: Feedback[];
        criteria?: Criterion[];
        /** From a stage that verifies the acceptance criteria. */
        verification?: true;
        /** From a built-in stage that checks one concern: its title. */
        check?: string;
      };
      /** Of a run that rates the risk: the result. */
      risk?: Risk;
    } & RunRef)
  | ({ type: "run.failed"; reason: string } & RunRef)
  /**
   * The run may not start for now, such as when the project's budget is used
   * up: nightmill tries again by itself. With `person`, only a person lets it
   * go on, by trying again, such as when the ticket reached its cost limit.
   */
  | ({ type: "run.held"; reason: string; person?: true } & RunRef)
  /** The agent asked instead of doing the work; the run left nothing else. */
  | ({ type: "run.asked"; questions: Question[] } & RunRef)
  /** A human answered what the agent asked. */
  | { type: "questions.answered"; stage: string; attempt: number; answers: Feedback[] }
  | ({
      type: "change.published";
      change?: PublishedChange;
      risk?: Risk;
      size?: ChangeSize;
      /** It was there before, for a task to work on. */
      theirs?: true;
      /** Relations the change brings into the architecture model that the project's rules forbid. */
      breaches?: RuleBreach[];
      /** The files it changes, up to `MAX_PATHS`; `manyPaths` if there are more. */
      paths?: string[];
      manyPaths?: true;
      /** The ticket's labels now. */
      labels?: string[];
    } & RunRef)
  | ({ type: "change.publish_failed"; reason: string } & RunRef)
  | {
      type: "gate.decided";
      stage: string;
      decision: "approved" | "rejected";
      feedback: Feedback[];
      /** Who decided, as `ticket.taken` names them: approval stages of four eyes count people. */
      by?: string;
    }
  /** The change request was merged: the work is accepted as it is. */
  | { type: "change.merged" }
  /**
   * nightmill cannot merge it by itself. With `conflict`, it conflicts with
   * `target`, the branch it is to be merged into, and the stage may resolve that;
   * otherwise a human has to look.
   */
  | {
      type: "change.merge_failed";
      reason: string;
      /** `repository`: one of the project's other repositories, where the conflict is. */
      conflict?: { target: string; repository?: string };
    }
  /** The change request was closed without merging. */
  | { type: "change.closed" }
  /** A human asks to try the blocked stage again. */
  | { type: "ticket.retried" }
  /** A developer works on the stage's branch by hand, while nightmill waits. */
  | { type: "ticket.taken"; by: string }
  /** They are done: the stage runs again from their commits, which go through its gates. */
  | { type: "ticket.given_back"; feedback: Feedback[] }
  | { type: "ticket.cancelled" };

export type Command =
  /** `target`: the branch the run gets to merge, as the feedback asks. */
  /** `ask`: the agent may ask before it works, if the ticket leaves something open. */
  /** `targetRepository`: the project's other repository where `target` is, if not its own. */
  | ({
      type: "start-run";
      feedback: Feedback[];
      target?: string;
      targetRepository?: string;
      ask?: true;
    } & RunRef)
  | ({ type: "cancel-run" } & RunRef)
  /** Push the run's branch and open or update the change request. */
  | ({ type: "publish" } & RunRef)
  /** Tell the tracker where the ticket stands. */
  | { type: "report"; status: TicketStatus; stage?: string }
  /** Tell the channels of a `notify` stage that the ticket got there. */
  | { type: "notify"; stage: string; to: string[]; message?: string };

export interface OrchestratorOptions {
  /** Runs per round before the stage is blocked; a retry by a human grants one more. */
  maxAttempts: number;
  /** Times a gate may send a stage back before a human has to step in. */
  maxReworkRounds: number;
  /** Times the stage may run again to resolve merge conflicts before a human has to; 0 never. */
  maxConflictRounds?: number;
  /** Times the agent of a stage may ask before it has to decide alone. */
  maxQuestionRounds?: number;
  /** Times failed tests may send the work back before a human has to step in. */
  maxTestRounds?: number;
}

export const DEFAULT_OPTIONS: OrchestratorOptions = {
  maxAttempts: 2,
  maxReworkRounds: 3,
  maxConflictRounds: 2,
  maxQuestionRounds: 3,
  maxTestRounds: 2,
};

/** The tag under which a run that resolves conflicts finds `target`. */
export function conflictTag(target: string): string {
  return `nightmill/target/${target}`;
}

/** The tag under which an agent finds the project's other repository `name`. */
export function relatedTag(name: string): string {
  return `nightmill/repos/${name}`;
}

/** The tag at the commit where the ticket's work in the other repository `name` starts. */
export function relatedBaseTag(name: string): string {
  return `nightmill/bases/${name}`;
}

/** How a file in the project's other repository `name` is named next to the project's own. */
export function relatedPath(name: string, path: string): string {
  return `${name}:${path}`;
}

/** The tag under which a run finds `target` of the project's other repository `name`. */
export function relatedConflictTag(name: string, target: string): string {
  return `nightmill/targets/${name}/${target}`;
}

/** What a run is told when its change conflicts with `target`; in another repository, `repository`. */
export function conflictFeedback(target: string, repository?: string): Feedback {
  if (repository !== undefined) {
    const tag = relatedConflictTag(repository, target);
    return {
      author: "nightmill",
      body: [
        `Your work was approved, but it cannot be merged: its pull request in \`${repository}\` conflicts with changes on \`${target}\` there, the branch it is to be merged into. Your workspace has that branch as the tag \`${tag}\`.`,
        "",
        `In the worktree of \`${repository}\`, on its branch \`nightmill/write/${repository}\` as the project's other repositories say, merge it with \`git merge ${tag}\` and resolve every conflict so that both the changes on \`${target}\` and yours keep working. Then run the tests and commit the merge there. Do not rebase or rewrite the commits that are there, and change nothing the merge does not need: the result is rated again before it is merged.`,
      ].join("\n"),
    };
  }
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

/** Whether the agent of a run may still ask before it works. */
function mayAsk(stage: Stage | undefined, state: TicketState, options: OrchestratorOptions) {
  const max = options.maxQuestionRounds ?? DEFAULT_OPTIONS.maxQuestionRounds ?? 0;
  return stage?.kind === "agent" && stage.questions === true && (state.asked ?? 0) < max;
}

/**
 * The start of a run, with the branch it merges if its round resolves
 * conflicts, and whether it may ask.
 */
function startRun(
  state: TicketState,
  stage: string,
  attempt: number,
  feedback: Feedback[],
  ask: boolean,
): Command {
  const { target, targetRepository } = state;
  return {
    type: "start-run",
    stage,
    attempt,
    feedback,
    ...(target !== undefined && { target }),
    ...(targetRepository !== undefined && { targetRepository }),
    ...(ask && { ask: true as const }),
  };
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
  merge: "waiting",
  question: "waiting",
  gate: "waiting",
  manual: "waiting",
  blocked: "waiting",
  taken: "waiting",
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
  return ref.stage === runName(state) && ref.attempt === state.attempt;
}

/** What the current stage's runs are called: in a deploy stage, after the environment too. */
function runName({ stage = "", environment }: TicketState): string {
  return environment === undefined ? stage : deployName(stage, environment);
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

/** What holds for the whole ticket, from stage to stage. */
function ticketWideOf({
  attempts,
  tested,
  approved,
  published,
  merged,
  mergeConflicts,
  risk,
  theirs,
  sentBack,
  labels,
  paths,
  manyPaths,
  skipped,
  authors,
}: TicketState): Partial<TicketState> {
  return {
    ...(authors === undefined ? {} : { authors }),
    ...(sentBack === undefined ? {} : { sentBack }),
    ...(labels === undefined ? {} : { labels }),
    ...(paths === undefined ? {} : { paths }),
    ...(manyPaths && { manyPaths }),
    ...(skipped === undefined ? {} : { skipped }),
    ...(attempts === undefined ? {} : { attempts }),
    ...(risk === undefined ? {} : { risk }),
    ...(theirs && { theirs }),
    ...(tested === undefined ? {} : { tested }),
    ...(approved && { approved }),
    ...(published && { published }),
    ...(merged && { merged }),
    ...(mergeConflicts === undefined ? {} : { mergeConflicts }),
  };
}

/**
 * What stays the same within a round, however often a run or publication is
 * tried: with what holds for the whole ticket, and the group it runs in.
 */
function round(state: TicketState): Partial<TicketState> {
  const {
    attempt,
    tries,
    rework,
    reviews,
    conflicts,
    target,
    targetRepository,
    asked,
    feedback,
    environment,
    group,
  } = state;
  return {
    ...ticketWideOf(state),
    attempt,
    tries,
    rework,
    ...(environment === undefined ? {} : { environment }),
    ...(asked === undefined ? {} : { asked }),
    ...(reviews === undefined ? {} : { reviews }),
    ...(conflicts === undefined ? {} : { conflicts }),
    ...(target === undefined ? {} : { target }),
    ...(targetRepository === undefined ? {} : { targetRepository }),
    ...(feedback === undefined ? {} : { feedback }),
    ...(group === undefined ? {} : { group }),
    ...(state.alongside === undefined ? {} : { alongside: state.alongside }),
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
  config: FactoryConfig,
  before: TicketState,
  stage: Stage,
  rework: number,
  feedback: Feedback[],
): Transition {
  // What holds for the whole ticket goes on from stage to stage.
  const { attempts, published, theirs } = before;
  const { risk, ...rest } = ticketWideOf(before);
  const ticketWide = {
    ...rest,
    // The rating of the change so far, where stages of the flow act on it.
    ...(risk === undefined || !actsOnRisk(config) ? {} : { risk }),
  };
  // A condition that does not hold leaves the stage out, with why; one not known does not.
  if (stage.when !== undefined) {
    if (holds(stage.when, factsOf({ ...before, ...ticketWide })) === false) {
      const why = "its `when` does not hold";
      const here = inPhase(stage.name, "running", {
        ...ticketWide,
        skipped: { ...before.skipped, [stage.name]: why },
      });
      return chain(before, [], advance(config, here));
    }
  }
  switch (stage.kind) {
    case "command":
    case "agent": {
      // Rework continues the stage's numbering: events of earlier runs stay stale.
      const attempt =
        (before.stage === stage.name ? before.attempt : (attempts?.[stage.name] ?? 0)) + 1;
      // Work that may change the code is rated anew.
      const { risk: _, ...unrated } = ticketWide;
      const after = inPhase(stage.name, "running", {
        ...(stage.kind === "agent" && stage.verifies ? ticketWide : unrated),
        attempt,
        tries: 1,
        rework,
        ...(feedback.length === 0 ? {} : { feedback }),
      });
      // Entered anew, or sent back by a human: the agent may ask again.
      const ask = stage.kind === "agent" && stage.questions === true;
      return to(before, after, [startRun(after, stage.name, attempt, feedback, ask)]);
    }
    case "manual":
      return to(before, inPhase(stage.name, "manual", { ...ticketWide, rework }), []);
    case "tests": {
      if (stage.run === undefined) {
        const reason =
          "the suites have no `command` under `suites` in factory.yaml: a human runs the tests and approves";
        return to(before, { ...inPhase(stage.name, "manual", ticketWide), reason }, []);
      }
      const attempt =
        (before.stage === stage.name ? before.attempt : (attempts?.[stage.name] ?? 0)) + 1;
      const after = inPhase(stage.name, "running", { ...ticketWide, attempt, tries: 1, rework });
      return to(before, after, [startRun(after, stage.name, attempt, [], false)]);
    }
    case "external":
    case "check": {
      const attempt =
        (before.stage === stage.name ? before.attempt : (attempts?.[stage.name] ?? 0)) + 1;
      const after = inPhase(stage.name, "running", { ...ticketWide, attempt, tries: 1, rework });
      return to(before, after, [startRun(after, stage.name, attempt, [], false)]);
    }
    case "deploy": {
      const attempt =
        (before.stage === stage.name ? before.attempt : (attempts?.[stage.name] ?? 0)) + 1;
      return deployTo(before, stage, 0, { ...ticketWide, rework, attempt: attempt - 1 });
    }
    case "merge":
      return reachMerge(config, before, stage, inPhase(stage.name, "merge", ticketWide));
    case "notify": {
      // It only tells: the ticket goes on at once.
      const here = inPhase(stage.name, "running", ticketWide);
      const notify: Command = {
        type: "notify",
        stage: stage.name,
        to: stage.to,
        ...(stage.message === undefined ? {} : { message: stage.message }),
      };
      return chain(before, [notify], advance(config, here));
    }
    case "risk": {
      // Without an agent, the rules rated the change as it was published.
      if (config.risk?.assess === undefined || !published || theirs) {
        return chain(before, [], advance(config, inPhase(stage.name, "running", ticketWide)));
      }
      const attempt = (attempts?.[stage.name] ?? 0) + 1;
      const after = inPhase(stage.name, "assessing", { ...ticketWide, attempt, tries: 1 });
      return to(before, after, [
        { type: "start-run", stage: assessName(stage.name), attempt, feedback: [] },
      ]);
    }
    case "approval":
      return reachApproval(config, before, stage, inPhase(stage.name, "gate", ticketWide));
    case "review": {
      // Nothing was published that it could look at.
      if (!published || theirs) {
        return chain(before, [], advance(config, inPhase(stage.name, "running", ticketWide)));
      }
      const attempt = (attempts?.[stage.name] ?? 0) + 1;
      const after = inPhase(stage.name, "reviewing", { ...ticketWide, attempt, tries: 1 });
      return to(before, after, [
        { type: "start-run", stage: reviewName(stage.name), attempt, feedback: [] },
      ]);
    }
  }
}

/**
 * What the agent of a `review` stage decided: approved, the ticket goes on;
 * otherwise the work goes back to the agent stage before it, with the
 * comments, as often as the stage's `rounds` let it; then a person decides.
 */
function reviewedAtStage(
  config: FactoryConfig,
  state: TicketState,
  stage: ReviewStage,
  review: { approved: boolean; feedback: Feedback[]; criteria?: Criterion[] } | undefined,
): Transition {
  if (review === undefined) return askHuman(config, state, "the agent review left no result");
  if (review.approved) return advance(config, state);
  const times = state.sentBack?.[stage.name] ?? 0;
  const back = writerBefore(config, stage.name);
  if (back === undefined || times >= stage.rounds) {
    return askHuman(config, state, `the agent review at \`${stage.name}\` still asks for changes`);
  }
  const feedback = [
    ...unmetCriteria(`The agent review at \`${stage.name}\``, review.criteria),
    ...review.feedback,
  ];
  const counted = { ...state, sentBack: { ...state.sentBack, [stage.name]: times + 1 } };
  return enter(config, left(counted), back, state.rework, feedback);
}

/**
 * The ticket reached an `approval` stage. It passes by itself if the project
 * lets changes of the rated risk pass; otherwise people decide.
 */
function reachApproval(
  config: FactoryConfig,
  before: TicketState,
  stage: ApprovalStage,
  here: TicketState,
): Transition {
  const limit =
    stage.autoApprove === false || (stage.approvals ?? 1) > 1
      ? undefined
      : config.risk?.autoApprove;
  const { risk } = here;
  if (limit === undefined || limit === "none") {
    const people = (stage.approvals ?? 1) > 1 ? ` of ${stage.approvals} people` : "";
    return chain(
      before,
      [],
      askHuman(config, here, `waits for approval${people} at \`${stage.name}\``),
    );
  }
  if (risk === undefined) {
    return chain(before, [], askHuman(config, here, "the risk of this change is not known"));
  }
  if (!atMost(risk.level, limit)) {
    return chain(before, [], askHuman(config, here, `this change is of ${risk.level} risk`));
  }
  return chain(before, [], advance(config, here));
}

/**
 * The ticket reached its `merge` stage. What nightmill merges by itself, it
 * merges; a person merges what a person approved, or where the project does
 * not let nightmill merge. With nothing to merge, it goes on.
 */
function reachMerge(
  config: FactoryConfig,
  before: TicketState,
  stage: MergeStage,
  here: TicketState,
): Transition {
  if (here.merged || !here.published || here.theirs)
    return chain(before, [], advance(config, here));
  // A rating too high to pass by itself, such as one a `risk` stage gave late, waits for a person.
  const limit = config.risk?.autoApprove;
  const upTo = limit === "low" || limit === "medium" ? limit : "low";
  const tooHigh = here.risk !== undefined && !atMost(here.risk.level, upTo);
  if (config.risk?.autoMerge && !here.approved && !tooHigh) {
    return to(before, { ...here, phase: "merging", status: "running" }, []);
  }
  if (tooHigh && here.risk !== undefined) {
    return chain(before, [], askHuman(config, here, `this change is of ${here.risk.level} risk`));
  }
  if (config.unattended) return to(before, { ...INITIAL_STATE, status: "done" }, []);
  return to(before, { ...here, reason: `waits to be merged at \`${stage.name}\`` }, []);
}

/**
 * A transition that goes on from `before`, with `commands` first: reported
 * once, from `before` to where it ends.
 */
function chain(before: TicketState, commands: Command[], then: Transition): Transition {
  const rest = then.commands.filter(({ type }) => type !== "report");
  return to(before, then.state, [...commands, ...rest]);
}

/**
 * A review asks for changes while the ticket waits at its `merge` or an
 * `approval` stage: the work goes back to the agent stage the flow sends
 * failed work to, with the review's comments; without one, or after the rounds
 * of rework, a person decides.
 */
function backToWriter(
  config: FactoryConfig,
  state: TicketState,
  feedback: Feedback[],
  options: OrchestratorOptions,
): Transition {
  const back = writerBefore(config, state.stage ?? "");
  if (back === undefined) return askHuman(config, state, "a review asks for changes");
  if (state.rework >= roundsAt(config, state.stage, options.maxReworkRounds)) {
    return askHuman(config, state, `reviews sent the work back ${state.rework} times`);
  }
  return enter(config, left(state), back, state.rework + 1, feedback);
}

/**
 * nightmill could not merge at the `merge` stage. A conflict goes to the
 * agent stage before it, which merges the target branch into its own, as a
 * stage that merges by itself at its gate does; anything else, a person decides.
 */
function mergeFailed(
  config: FactoryConfig,
  state: TicketState,
  event: Extract<TicketEvent, { type: "change.merge_failed" }>,
  options: OrchestratorOptions,
): Transition {
  const back = writerBefore(config, state.stage ?? "");
  const conflicts = state.mergeConflicts ?? 0;
  const max = options.maxConflictRounds ?? DEFAULT_OPTIONS.maxConflictRounds ?? 0;
  if (event.conflict === undefined || back === undefined) {
    return askHuman(config, state, event.reason);
  }
  if (conflicts >= max) {
    const tried = conflicts === 0 ? "" : `; ${conflicts} runs did not resolve the conflicts`;
    return askHuman(config, state, `${event.reason}${tried}`);
  }
  const { target, repository } = event.conflict;
  const feedback = [conflictFeedback(target, repository)];
  const entered = enter(
    config,
    left({ ...state, mergeConflicts: conflicts + 1 }),
    back,
    0,
    feedback,
  );
  // Its runs merge the target, as the feedback says.
  const after: TicketState = {
    ...entered.state,
    target,
    ...(repository !== undefined && { targetRepository: repository }),
  };
  // It merges the target, and asks nothing first.
  const commands = entered.commands.map((command): Command => {
    if (command.type !== "start-run") return command;
    const { ask: _, ...run } = command;
    return { ...run, target, ...(repository !== undefined && { targetRepository: repository }) };
  });
  return { state: after, commands };
}

/** How often `stage` may send work back: its `onFail.rounds`, within the instance's `max`. */
function roundsAt(config: FactoryConfig, stage: string | undefined, max: number): number {
  const own = config.stages.find(({ name }) => name === stage)?.onFail?.rounds;
  return own === undefined ? max : Math.min(own, max);
}

/** The agent stage that does the work, where the flow sends failed work from `stage`. */
function writerBefore(config: FactoryConfig, stage: string) {
  const name = next(flowOf(config), stage, "failed");
  const found = config.stages.find((candidate) => candidate.name === name);
  return found?.kind === "agent" && !found.verifies ? found : undefined;
}

/** Whether the ticket's flow has a stage of one of `kinds`. */
function flowHas(config: FactoryConfig, kinds: readonly Stage["kind"][]): boolean {
  const { stages } = flowOf(config);
  return config.stages.some((stage) => kinds.includes(stage.kind) && stages.includes(stage.name));
}

/** Whether a stage of one of `kinds` comes after `stage` in the ticket's flow. */
function comesAfter(config: FactoryConfig, stage: string, kinds: readonly Stage["kind"][]) {
  const flow = flowOf(config);
  return config.stages.some(
    (later) =>
      kinds.includes(later.kind) &&
      flow.stages.includes(later.name) &&
      earlier(flow, later.name).includes(stage),
  );
}

/**
 * Whether stages of the flow act on the rating of earlier work, so that it
 * goes on with the ticket from stage to stage until the code changes again.
 */
const actsOnRisk = (config: FactoryConfig) =>
  flowHas(config, ["risk", "approval"]) ||
  config.stages.some((stage) => stage.when !== undefined && looksAtRisk(stage.when)) ||
  flowOf(config).edges.some((edge) => edge.when !== undefined && looksAtRisk(edge.when));

/** What conditions look at: what the ticket changed, its labels and its risk. */
function factsOf(state: TicketState): Facts {
  return {
    paths: state.manyPaths ? undefined : (state.paths ?? []),
    labels: state.labels ?? [],
    risk: state.risk,
  };
}

/**
 * The `merge` stage that merges what the ticket works on at `from`: that
 * stage itself, or the first that comes after it in the ticket's flow.
 */
function mergeStage(config: FactoryConfig, from: string | undefined): MergeStage | undefined {
  const flow = flowOf(config);
  return flow.stages
    .flatMap((name) => {
      const found = config.stages.find((stage) => stage.name === name);
      return found?.kind === "merge" ? [found] : [];
    })
    .find(({ name }) => from === undefined || name === from || earlier(flow, name).includes(from));
}

/**
 * Deploys to the environment at `index`: its scripts run, or a human deploys.
 * `extra` holds what goes on, with the number of the stage's last run.
 */
function deployTo(
  before: TicketState,
  stage: DeployStage,
  index: number,
  extra: Partial<TicketState>,
): Transition {
  const environment = stage.environments[index];
  if (environment === undefined) throw new Error(`stage ${stage.name} has no environment ${index}`);
  const { name } = environment;
  if (environment.run === undefined && environment.pipeline === undefined) {
    const reason = `a human deploys to ${name}: it has no \`command\` or \`pipeline\` in factory.yaml`;
    return to(
      before,
      { ...inPhase(stage.name, "manual", { ...extra, environment: name }), reason },
      [],
    );
  }
  const attempt = (extra.attempt ?? 0) + 1;
  const after = inPhase(stage.name, "running", { ...extra, attempt, tries: 1, environment: name });
  return to(before, after, [startRun(after, deployName(stage.name, name), attempt, [], false)]);
}

/** An environment is deployed: its gate decides, and the next one follows. */
function deployed(config: FactoryConfig, before: TicketState, stage: DeployStage): Transition {
  const index = stage.environments.findIndex(({ name }) => name === before.environment);
  const environment = stage.environments[index];
  if (environment === undefined) return ignore(before, "unknown environment");
  if (environment.gate.mode !== "auto") {
    const reason = `deployed to ${environment.name}`;
    return to(before, { ...before, phase: "gate", status: "waiting", reason }, []);
  }
  return nextEnvironment(config, before, stage);
}

/** After an environment's gate let it pass. */
function nextEnvironment(
  config: FactoryConfig,
  before: TicketState,
  stage: DeployStage,
): Transition {
  const index = stage.environments.findIndex(({ name }) => name === before.environment);
  if (index + 1 < stage.environments.length) {
    const { attempts, tested, attempt, approved, published } = before;
    return deployTo(before, stage, index + 1, {
      ...(attempts === undefined ? {} : { attempts }),
      ...(tested === undefined ? {} : { tested }),
      ...(approved && { approved }),
      ...(published && { published }),
      attempt,
    });
  }
  const last = isLast(flowOf(config), stage.name, factsOf(before));
  const auto = stage.environments.at(-1)?.gate.mode === "auto";
  if (
    last &&
    auto &&
    config.risk?.autoMerge &&
    !before.theirs &&
    !before.approved &&
    !before.merged
  ) {
    return to(before, { ...before, phase: "merging", status: "running" }, []);
  }
  const { environment: _, ...rest } = before;
  return advance(config, rest);
}

/** The stage the flow leads to from the current one, or the end of the pipeline. */
function advance(config: FactoryConfig, before: TicketState): Transition {
  const then = next(flowOf(config), before.stage ?? "", "passed", factsOf(before));
  if (then === undefined || then === END) {
    // Its change request is still open, and nightmill does not merge it: a person does,
    // and until then the ticket is not done.
    if (before.published && !before.theirs && !before.merged && !config.unattended) {
      const { reason: _, environment: __, ...rest } = before;
      return to(before, { ...rest, phase: "merge", status: "waiting" }, []);
    }
    return to(before, { ...INITIAL_STATE, status: "done" }, []);
  }
  const group = groupOf(flowOf(config), then);
  const stage = config.stages.find(({ name }) => name === then);
  if (stage === undefined && group?.node !== then) return missing(before, then);
  // Stages listed in between that its way leads past: the ticket does not pass them.
  const { stages } = flowOf(config);
  const from = stages.indexOf(before.stage ?? "");
  const past = from === -1 ? [] : stages.slice(from + 1, Math.max(from + 1, stages.indexOf(then)));
  const passedBy =
    past.length === 0
      ? before
      : {
          ...before,
          skipped: {
            ...before.skipped,
            ...Object.fromEntries(past.map((name) => [name, "the ticket's way leads past it"])),
          },
        };
  if (group !== undefined && group.node === then) return enterGroup(config, left(passedBy), group);
  return enter(config, left(passedBy), stage as Stage, 0, []);
}

/**
 * Starts the stages of a group side by side: each one's run at once. The
 * ticket shows at the first of them; its state keeps each one's run.
 */
function enterGroup(
  config: FactoryConfig,
  before: TicketState,
  group: FlowGroup,
  /** On a retry: the stages that passed already, which do not run again. */
  through: Readonly<Record<string, { attempt: number; passed?: true }>> = {},
): Transition {
  const members = group.stages.map((name) => config.stages.find((stage) => stage.name === name));
  const gone = group.stages.find((_, index) => members[index] === undefined);
  if (gone !== undefined) return missing(before, gone);
  const { risk, ...kept } = ticketWideOf(before);
  const wide = { ...kept, ...(risk === undefined || !actsOnRisk(config) ? {} : { risk }) };
  type Run = NonNullable<TicketState["alongside"]>[string];
  const alongside: Record<string, Run> = Object.fromEntries(
    group.stages.map((name): [string, Run] => {
      const passed = through[name];
      if (passed?.passed) return [name, { attempt: passed.attempt, passed: true }];
      return [name, { attempt: (before.attempts?.[name] ?? 0) + 1 }];
    }),
  );
  const starting = group.stages.filter((name) => !alongside[name]?.passed);
  const [lead = ""] = group.stages;
  const after = inPhase(lead, "running", {
    ...wide,
    attempt: alongside[lead]?.attempt ?? 1,
    tries: 1,
    group: group.node,
    alongside,
  });
  return to(
    before,
    after,
    starting.map((name) => startRun(after, name, alongside[name]?.attempt ?? 1, [], false)),
  );
}

/** The runs of a group's stages that have no result yet, to be stopped, but `except`. */
function stopAlongside(state: TicketState, except?: string): Command[] {
  return Object.entries(state.alongside ?? {}).flatMap(([name, run]) =>
    name === except || run.passed || run.failed || run.held
      ? []
      : [{ type: "cancel-run" as const, stage: name, attempt: run.attempt }],
  );
}

/**
 * The state as if the ticket were only in `stage` of its group: so that what
 * a stage's result does, such as sending work back, works as for one stage.
 * The runs of all its stages count.
 */
function outOfGroup(state: TicketState, stage: string): TicketState {
  const { group: _, alongside = {}, ...rest } = state;
  const attempts = {
    ...rest.attempts,
    ...Object.fromEntries(Object.entries(alongside).map(([name, { attempt }]) => [name, attempt])),
  };
  return { ...rest, stage, attempt: alongside[stage]?.attempt ?? rest.attempt, attempts };
}

/**
 * A run of a stage in a group has ended. The group goes on once all of its
 * stages passed, or with `join: any` once one did. A stage that fails sends
 * the work back as it would alone, and the others stop; with `join: any`,
 * only once none can pass any more.
 */
function atMember(
  config: FactoryConfig,
  state: TicketState,
  event: Extract<TicketEvent, { type: "run.succeeded" | "run.failed" | "run.held" }>,
  options: OrchestratorOptions,
): Transition {
  const run = state.alongside?.[event.stage];
  const flow = flowOf(config);
  const group = state.group === undefined ? undefined : groupOf(flow, state.group);
  const stage = config.stages.find(({ name }) => name === event.stage);
  if (
    run === undefined ||
    run.attempt !== event.attempt ||
    run.passed ||
    run.failed ||
    state.phase !== "running" ||
    group === undefined ||
    stage === undefined
  ) {
    return ignore(state, "not the current run");
  }
  const stopped = stopAlongside(state, event.stage);
  const alone = outOfGroup(state, event.stage);
  type Run = NonNullable<TicketState["alongside"]>[string];
  // Those that passed keep their result; a retry runs only the others.
  const passedOnly = (all: Record<string, Run>) =>
    Object.fromEntries(Object.entries(all).filter(([, each]) => each.passed));
  // It could not start, such as while the project runs as many as it may: it waits for
  // the others, and starts again once one of them is through.
  if (event.type === "run.held") {
    const marked: Record<string, Run> = {
      ...state.alongside,
      [event.stage]: { attempt: run.attempt, held: true },
    };
    const busy = Object.values(marked).some((each) => !each.passed && !each.failed && !each.held);
    if (busy && !event.person) return to(state, { ...state, alongside: marked }, []);
    // Nothing runs any more: the ticket waits, and a retry starts what has not passed.
    const after = {
      ...blocked({ ...alone, group: group.node }, "running", event.reason),
      alongside: passedOnly(marked),
    };
    return to(state, event.person ? after : { ...after, held: true }, stopped);
  }
  // An agent's run failed: a person looks, and a retry starts what has not passed.
  if (event.type === "run.failed" && stage.kind !== "tests") {
    const reason = `run ${run.attempt} of \`${stage.name}\` failed: ${event.reason}`;
    const after = {
      ...blocked({ ...alone, group: group.node }, "running", reason),
      alongside: passedOnly(state.alongside ?? {}),
    };
    return to(state, after, stopped);
  }
  let failure: (() => Transition) | undefined;
  if (event.type === "run.failed") {
    const hidden = stage.kind === "tests" && stage.hidden === true;
    failure = () => testsFailed(config, alone, event.reason, options, hidden);
  } else if (stage.kind === "check") {
    const review = event.review;
    if (review === undefined) {
      failure = () => askHuman(config, alone, `the check \`${stage.name}\` gave no verdict`);
    } else if (!review.approved) {
      failure = () => notVerified(config, alone, review, options, checkTitle(stage.name));
    }
  } else if (stage.kind === "external") {
    const review = event.review;
    if (review === undefined) {
      failure = () => askHuman(config, alone, `\`${stage.name}\` got no answer`);
    } else if (!review.approved) {
      failure = () => rejected(config, alone, stage.name, review.feedback, options);
    }
  } else if (stage.kind === "agent" && stage.verifies) {
    const check = stage.uses && BUILTIN_STAGES[stage.uses].title;
    const review = event.review;
    if (review === undefined) {
      failure = () => askHuman(config, alone, `the ${check ?? "verification"} gave no verdict`);
    } else if (!review.approved) {
      failure = () => notVerified(config, alone, review, options, check);
    }
  }
  const result: Run = failure
    ? { attempt: run.attempt, failed: true }
    : { attempt: run.attempt, passed: true };
  const marked: Record<string, Run> = { ...state.alongside, [event.stage]: result };
  const results = Object.values(marked);
  if (failure !== undefined) {
    // With `join: any`, another stage may still pass.
    if (group.join === "any" && results.some((each) => !each.passed && !each.failed)) {
      return to(state, { ...state, alongside: marked }, []);
    }
    return chain(state, stopped, failure());
  }
  const done = group.join === "any" || results.every((each) => each.passed);
  if (!done) {
    // One is through: those that could not start try again.
    const again = Object.entries(marked).filter(([, each]) => each.held);
    const restarted: Record<string, Run> = {
      ...marked,
      ...Object.fromEntries(again.map(([name, each]) => [name, { attempt: each.attempt + 1 }])),
    };
    const next = { ...state, alongside: restarted };
    return to(
      state,
      next,
      again.map(([name, each]) => startRun(next, name, each.attempt + 1, [], false)),
    );
  }
  // All through: the group's way goes on, as a stage's would once it passed.
  const through = { ...outOfGroup({ ...state, alongside: marked }, event.stage) };
  if (
    isLast(flow, group.node, factsOf(through)) &&
    config.risk?.autoMerge &&
    !through.theirs &&
    !through.approved &&
    !through.merged
  ) {
    return to(state, { ...through, phase: "merging", status: "running" }, stopped);
  }
  return chain(state, stopped, advance(config, { ...through, stage: group.node, attempt: 0 }));
}

/**
 * The ticket's flow leads to a stage its pipeline no longer has, such as one
 * taken out of `factory.yaml` since it started: a human decides.
 */
function missing(before: TicketState, stage: string): Transition {
  const reason = `the ticket's flow goes on to \`${stage}\`, which its pipeline no longer has`;
  return to(before, blocked(before, "running", reason), []);
}

/** The state as a stage is left: its last run's number is kept. */
function left(before: TicketState): TicketState {
  if (before.stage === undefined || before.attempt === 0) return before;
  return { ...before, attempts: { ...before.attempts, [before.stage]: before.attempt } };
}

/**
 * Failed tests or unmet acceptance criteria send the work back to the last
 * agent stage before them that does the work, with what went wrong; after
 * `maxTestRounds`, or without such a stage, a human looks.
 */
function sendBack(
  config: FactoryConfig,
  before: TicketState,
  feedback: Feedback[],
  /** What went wrong, for humans, in a few words, and the details. */
  what: string,
  detail: string | undefined,
  options: OrchestratorOptions,
): Transition {
  const name = next(flowOf(config), before.stage ?? "", "failed", factsOf(before));
  const back = config.stages.find((stage) => stage.name === name);
  const tested = (before.tested ?? 0) + 1;
  const max = roundsAt(
    config,
    before.stage,
    options.maxTestRounds ?? DEFAULT_OPTIONS.maxTestRounds ?? 0,
  );
  if (back === undefined || tested > max) {
    const why = back === undefined ? "" : ` after ${max} rounds of fixing`;
    const reason = `${what}${why}${detail === undefined ? "" : `: ${detail}`}`;
    return to(before, blocked(before, "running", reason), []);
  }
  return enter(config, left({ ...before, tested }), back, 0, feedback);
}

function testsFailed(
  config: FactoryConfig,
  before: TicketState,
  reason: string,
  options: OrchestratorOptions,
  hidden = false,
): Transition {
  if (hidden) {
    // The agent must not learn the tests from their output: it gets only that they failed.
    const body = `The protected acceptance tests of stage \`${before.stage}\` failed. You cannot see them or their output, and must not try to find them. Check your work against the ticket and its acceptance criteria once more, including edge cases and error handling, and fix what does not meet them.`;
    const why = "the protected acceptance tests failed; their output is in the run's log";
    return sendBack(config, before, [{ author: TESTS, body }], "the tests failed", why, options);
  }
  const feedback: Feedback = {
    author: TESTS,
    body: [
      `The tests of stage \`${before.stage}\` failed. Make them pass: fix the code, or a test if the test is wrong. The end of their output:`,
      "```",
      reason,
      "```",
    ].join("\n"),
  };
  return sendBack(config, before, [feedback], "the tests failed", reason, options);
}

/**
 * The change brings relations the architecture rules forbid: the stage that
 * made it fixes that, as often as tests may be fixed; then a human decides.
 */
function rulesBroken(
  config: FactoryConfig,
  before: TicketState,
  stage: Stage,
  breaches: RuleBreach[],
  options: OrchestratorOptions,
): Transition {
  const lines = breaches.map(
    ({ relation, rule, because }) =>
      `- \`${relation}\`: the rule \`${rule}\` forbids it, because ${because}`,
  );
  const what = `the change breaks the architecture rules (${breaches.map(({ relation }) => `\`${relation}\``).join(", ")})`;
  const tested = (before.tested ?? 0) + 1;
  const max = options.maxTestRounds ?? DEFAULT_OPTIONS.maxTestRounds ?? 0;
  if (tested > max) {
    return to(before, blocked(before, "running", `${what} after ${max} rounds of fixing`), []);
  }
  const feedback: Feedback = {
    author: "nightmill's architecture rules",
    body: [
      "The change brings relations into the architecture model that the project's rules in `factory.yaml` forbid. Change the code and the model so that neither has them; do not change the rules:",
      ...lines,
    ].join("\n"),
  };
  return enter(config, left({ ...before, tested }), stage, 0, [feedback]);
}

/** A verification that found acceptance criteria not met: what it found goes back. */
function notVerified(
  config: FactoryConfig,
  before: TicketState,
  review: { feedback: Feedback[]; criteria?: Criterion[] },
  options: OrchestratorOptions,
  /** The title of the built-in stage that checked, if it was one: it looks at its own concern. */
  check?: string,
): Transition {
  if (check !== undefined) {
    return sendBack(
      config,
      before,
      review.feedback,
      `the ${check.toLowerCase()} found problems`,
      undefined,
      options,
    );
  }
  const unmet = (review.criteria ?? []).filter(({ met }) => met !== "yes").length;
  const summary = unmetCriteria(`Stage \`${before.stage}\``, review.criteria, VERIFIER);
  const what = `the verification found ${unmet === 0 ? "problems" : `${unmet} acceptance criteria not met`}`;
  return sendBack(config, before, [...summary, ...review.feedback], what, undefined, options);
}

/** What was not met of the criteria an agent checked, as feedback for the agent that does the work. */
function unmetCriteria(who: string, criteria: Criterion[] = [], author = REVIEWER): Feedback[] {
  const unmet = criteria.filter(({ met }) => met !== "yes");
  if (unmet.length === 0) return [];
  const lines = unmet.map(
    ({ text, met, evidence }) =>
      `- ${text} (${met === "no" ? "not met" : "unclear"})${evidence ? `: ${evidence}` : ""}`,
  );
  return [
    { author, body: [`${who} checked the acceptance criteria. Not met yet:`, ...lines].join("\n") },
  ];
}

/** Who reviews the work of an agent before a human does. */
const REVIEWER = "nightmill's agent review";

/**
 * Tests or a verification passed. They change nothing, so the gate decides at
 * once; passed without a human as the last gate, nightmill may merge.
 */
function passed(
  config: FactoryConfig,
  before: TicketState,
  stage: Stage,
  reason: string,
): Transition {
  if ("gate" in stage && stage.gate.mode === "auto") {
    if (
      isLast(flowOf(config), stage.name, factsOf(before)) &&
      config.risk?.autoMerge &&
      !before.theirs &&
      !before.approved &&
      !before.merged
    ) {
      return to(before, { ...before, phase: "merging", status: "running" }, []);
    }
    return advance(config, before);
  }
  return to(before, { ...before, phase: "gate", status: "waiting", reason }, []);
}

/** How a check stage names itself where it sends work back: "the check `secrets` found problems". */
const checkTitle = (name: string) => `check \`${name}\``;

/** The system an `external` stage asked said no: the work goes back with why. */
function rejected(
  config: FactoryConfig,
  before: TicketState,
  name: string,
  feedback: Feedback[],
  options: OrchestratorOptions,
): Transition {
  return sendBack(config, before, feedback, `\`${name}\` was rejected`, undefined, options);
}

/** Who sends work back when the acceptance criteria are not met. */
export const VERIFIER = "nightmill's verification";

/** Who sends work back when its tests fail. */
export const TESTS = "nightmill's tests";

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
  review: { approved: boolean; feedback: Feedback[]; criteria?: Criterion[] } | undefined,
): Transition {
  if (stage?.kind !== "agent" || review === undefined) {
    return askHuman(config, state, "the agent review left no result");
  }
  if (review.approved) return reachGate(config, state, stage);
  const feedback = [
    ...unmetCriteria(`The agent review of stage \`${stage.name}\``, review.criteria),
    ...review.feedback,
  ];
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
  return to(state, after, [startRun(after, stage.name, attempt, feedback, false)]);
}

/** After the work of a stage is done (and published): the gate, once the risk is rated. */
function reachGate(config: FactoryConfig, before: TicketState, stage: Stage): Transition {
  // Where the flow has a `risk` stage, that one asks the agent.
  if (
    stage.kind === "agent" &&
    config.risk?.assess !== undefined &&
    !comesAfter(config, stage.name, ["risk"])
  ) {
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
  // Where the flow approves later at a stage of its own, that one decides on the risk.
  if (auto && (rules === undefined || comesAfter(config, stage.name, ["approval"]))) {
    return advance(config, before);
  }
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
  if (
    isLast(flowOf(config), stage.name, factsOf(before)) &&
    rules.autoMerge &&
    !before.theirs &&
    !before.merged
  ) {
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
    if (state.alongside !== undefined && phase === "running") return stopAlongside(state);
    const runs = {
      running: runName(state),
      reviewing: reviewName(name),
      assessing: assessName(name),
    };
    if (phase === undefined || !(phase in runs)) return [];
    return [{ type: "cancel-run", stage: runs[phase as keyof typeof runs], attempt }];
  };

  switch (event.type) {
    case "ticket.imported": {
      if (state.stage !== undefined) return ignore(state, "the ticket has started already");
      const labelled = event.labels === undefined ? state : { ...state, labels: event.labels };
      const name = first(flowOf(config), factsOf(labelled));
      const group = name === undefined ? undefined : groupOf(flowOf(config), name);
      if (group !== undefined && group.node === name) return enterGroup(config, labelled, group);
      const entered = config.stages.find((candidate) => candidate.name === name);
      if (entered === undefined) return ignore(state, "the pipeline has no stages");
      return enter(config, labelled, entered, 0, []);
    }

    case "run.succeeded": {
      if (state.alongside?.[event.stage] !== undefined) {
        return atMember(config, state, event, options);
      }
      if (isReview(state, event)) {
        if (stage?.kind === "review") return reviewedAtStage(config, state, stage, event.review);
        return reviewed(config, state, stage, event.review);
      }
      if (isAssessment(state, event)) {
        if (stage === undefined || event.risk === undefined) {
          return askHuman(config, state, "the risk of this change is not known");
        }
        if (stage.kind === "risk") return advance(config, { ...state, risk: event.risk });
        return decideGate(config, { ...state, risk: event.risk }, stage);
      }
      if (state.phase !== "running" || !isCurrent(state, event)) {
        return ignore(state, "not the current run");
      }
      // The tests passed; they change nothing, so there is nothing to publish.
      if (stage?.kind === "tests") return passed(config, state, stage, "the tests passed");
      if (stage?.kind === "deploy") return deployed(config, state, stage);
      // A check changes nothing either: its findings decide.
      if (stage?.kind === "check") {
        if (event.review === undefined) {
          return askHuman(config, state, `the check \`${stage.name}\` gave no verdict`);
        }
        if (!event.review.approved) {
          return notVerified(config, state, event.review, options, checkTitle(stage.name));
        }
        return advance(config, state);
      }
      // The other system answered: its no goes back, as a person's at an approval.
      if (stage?.kind === "external") {
        if (event.review === undefined) {
          return askHuman(config, state, `\`${stage.name}\` got no answer`);
        }
        if (!event.review.approved) {
          return rejected(config, state, stage.name, event.review.feedback, options);
        }
        return advance(config, state);
      }
      if (stage?.kind === "agent" && stage.verifies) {
        const check = stage.uses && BUILTIN_STAGES[stage.uses].title;
        if (event.review === undefined) {
          return askHuman(config, state, `the ${check ?? "verification"} gave no verdict`);
        }
        if (!event.review.approved) return notVerified(config, state, event.review, options, check);
        return passed(
          config,
          state,
          stage,
          check ? `${check}: nothing has to change` : "the acceptance criteria are met",
        );
      }
      if (event.unchanged) return advance(config, state);
      const after: TicketState = { ...state, phase: "publishing" };
      return to(state, after, [{ type: "publish", stage: event.stage, attempt: event.attempt }]);
    }

    case "run.failed": {
      if (state.alongside?.[event.stage] !== undefined) {
        return atMember(config, state, event, options);
      }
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
      if (stage?.kind === "tests") {
        return testsFailed(config, state, event.reason, options, stage.hidden === true);
      }
      // Whether it is the code or the environment, a human looks; a retry deploys again.
      if (stage?.kind === "deploy") {
        const reason = `deploying to ${state.environment} failed: ${event.reason}`;
        return to(state, blocked(state, "running", reason), []);
      }
      // A command that failed has given its answer; an agent may do better the next time.
      if (state.tries < options.maxAttempts && stage?.kind !== "command") {
        const attempt = state.attempt + 1;
        return to(state, { ...state, attempt, tries: state.tries + 1 }, [
          startRun(
            state,
            event.stage,
            attempt,
            state.feedback ?? [],
            mayAsk(stage, state, options),
          ),
        ]);
      }
      return to(
        state,
        blocked(state, "running", `run ${state.attempt} failed: ${event.reason}`),
        [],
      );
    }

    case "run.held": {
      if (state.alongside?.[event.stage] !== undefined) {
        return atMember(config, state, event, options);
      }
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
      const after = blocked(before, "running", event.reason);
      return to(state, event.person ? after : { ...after, held: true }, []);
    }
    case "run.asked": {
      if (state.phase !== "running" || !isCurrent(state, event) || stage?.kind !== "agent") {
        return ignore(state, "not the current run");
      }
      const listed = event.questions.map(({ question }) => question).join(" ");
      if (config.unattended) {
        const reason = `the agent asked, and nobody answers here: ${listed}`;
        return to(state, { ...state, status: "cancelled", reason }, []);
      }
      const asked = (state.asked ?? 0) + 1;
      const max = options.maxQuestionRounds ?? DEFAULT_OPTIONS.maxQuestionRounds ?? 0;
      if (asked > max) {
        const reason = `the agent asked again after ${max} rounds of questions: ${listed}`;
        return to(state, { ...blocked(state, "running", reason), asked }, []);
      }
      const after: TicketState = {
        ...inPhase(stage.name, "question", { ...round(state), asked }),
        questions: event.questions,
        reason: "the agent has questions",
      };
      return to(state, after, []);
    }

    case "questions.answered": {
      if (state.phase !== "question" || event.stage !== state.stage || stage === undefined) {
        return ignore(state, "the stage has no questions to answer");
      }
      if (event.attempt !== state.attempt) return ignore(state, "these are older questions");
      const attempt = state.attempt + 1;
      // What the round was started with still holds; the answers come on top.
      const feedback = [...(state.feedback ?? []), ...event.answers];
      const after = inPhase(stage.name, "running", {
        ...round(state),
        attempt,
        tries: 1,
        feedback,
      });
      return to(state, after, [
        startRun(after, stage.name, attempt, feedback, mayAsk(stage, after, options)),
      ]);
    }

    case "change.published": {
      if (state.phase !== "publishing" || !isCurrent(state, event) || stage === undefined) {
        return ignore(state, "not the current publication");
      }
      // A new publication is rated anew: an old rating does not hold for it. After a merge,
      // it is a follow-up pull request, merged at the next merge stage.
      const { approved: _, risk: __, merged: ___, ...unapproved } = state;
      // What it changes counts with what the ticket changed before, such as before a merge.
      const changed = [...new Set([...(state.paths ?? []), ...(event.paths ?? [])])];
      const many = state.manyPaths || event.manyPaths || changed.length > MAX_PATHS;
      const { paths: _p, manyPaths: _m, ...unlisted } = unapproved;
      const published: TicketState = {
        ...unlisted,
        ...(many ? { manyPaths: true } : { paths: changed }),
        ...(event.labels && { labels: event.labels }),
        ...(event.risk && { risk: event.risk }),
        ...(event.theirs && { theirs: true }),
        ...(!event.theirs && { published: true }),
      };
      // A change that breaks the architecture rules goes no further by itself.
      if (event.breaches?.length && stage.kind === "agent") {
        return rulesBroken(config, published, stage, event.breaches, options);
      }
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
      const objects =
        (state.phase === "merging" || state.phase === "merge") && event.decision === "rejected";
      const waits = state.phase === "gate" || state.phase === "manual" || objects;
      if (event.stage !== state.stage || !waits) {
        return ignore(state, "the stage is not waiting for a decision");
      }
      if (stage === undefined) return ignore(state, "unknown stage");
      if (stage.kind === "merge") {
        if (event.decision === "rejected") {
          return backToWriter(config, state, event.feedback, options);
        }
        // What nightmill would not merge by itself, a person approved: a person merges it.
        const { reason: _, ...rest } = state;
        const waiting = `waits to be merged at \`${stage.name}\``;
        return to(
          state,
          { ...rest, approved: true, phase: "merge", status: "waiting", reason: waiting },
          [],
        );
      }
      if ((stage.kind === "approval" || stage.kind === "review") && event.decision === "rejected") {
        const { approved: _, ...unapproved } = state;
        return backToWriter(config, unapproved, event.feedback, options);
      }
      const needed = stage.kind === "approval" ? (stage.approvals ?? 1) : 1;
      if (event.decision === "approved" && needed > 1) {
        // Four eyes: different people, none of whom changed it by hand.
        if (event.by === undefined) return ignore(state, "who approves has to be known here");
        if (state.authors?.includes(event.by)) {
          return ignore(state, "you worked on this change by hand: another person approves it");
        }
        const so = state.approvedBy ?? [];
        if (so.includes(event.by))
          return ignore(state, "you approved it already: another person approves it");
        const approvedBy = [...so, event.by];
        if (approvedBy.length < needed) {
          const reason = `${approvedBy.length} of ${needed} approvals at \`${stage.name}\`: waits for another person`;
          return to(state, { ...state, approvedBy, reason }, []);
        }
      }
      // Whatever comes after it without a human, a human merges.
      const { approvedBy: _approvals, ...decided } = state;
      const approved: TicketState = { ...decided, approved: true };
      if (event.decision === "approved" && stage.kind === "deploy") {
        return nextEnvironment(config, approved, stage);
      }
      if (event.decision === "approved") return advance(config, approved);
      if (state.phase === "manual" || stage.kind !== "agent") {
        // Tests or a verification have nothing to rework: a human decides what now.
        if (objects) return askHuman(config, state, "a review asks for changes");
        return ignore(state, "a stage done by a human is not sent back");
      }
      if (state.rework >= options.maxReworkRounds) {
        // Nothing failed to repeat: a human decides, or takes over the change request.
        return askHuman(config, state, `the gate sent the stage back ${state.rework} times`);
      }
      return enter(config, state, stage, state.rework + 1, event.feedback);
    }

    case "change.merged": {
      if (state.merged) return ignore(state, "it is merged already");
      const merge = mergeStage(config, state.stage);
      if (merge === undefined) return to(state, { ...INITIAL_STATE, status: "done" }, running());
      // Merged, by nightmill or by a person, also before the flow got there:
      // what comes before the merge is over, what comes after it begins.
      const { reason: _, environment: __, ...rest } = left(state);
      const merged: TicketState = { ...rest, stage: merge.name, merged: true };
      return chain(state, running(), advance(config, merged));
    }

    case "change.merge_failed": {
      if (state.phase !== "merging") return ignore(state, "nightmill is not merging it");
      if (stage?.kind === "merge") return mergeFailed(config, state, event, options);
      const conflicts = state.conflicts ?? 0;
      const max = options.maxConflictRounds ?? DEFAULT_OPTIONS.maxConflictRounds ?? 0;
      if (event.conflict === undefined || stage?.kind !== "agent") {
        return askHuman(config, state, event.reason);
      }
      if (conflicts >= max) {
        const tried = conflicts === 0 ? "" : `; ${conflicts} runs did not resolve the conflicts`;
        return askHuman(config, state, `${event.reason}${tried}`);
      }
      const { target, repository } = event.conflict;
      const attempt = state.attempt + 1;
      const feedback = [conflictFeedback(target, repository)];
      const { targetRepository: _, ...earlier } = round(state);
      const after = inPhase(stage.name, "running", {
        ...earlier,
        attempt,
        tries: 1,
        conflicts: conflicts + 1,
        target,
        ...(repository !== undefined && { targetRepository: repository }),
        feedback,
      });
      return to(state, after, [startRun(after, stage.name, attempt, feedback, false)]);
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
      // Stages side by side run again together.
      const group = state.group === undefined ? undefined : groupOf(flowOf(config), state.group);
      if (group !== undefined) {
        const { group: _, alongside: through = {}, ...again } = round(state);
        return enterGroup(config, { ...state, ...again, status: state.status }, group, through);
      }
      const attempt = state.attempt + 1;
      const again = { ...round(state), attempt, tries: state.tries + 1 };
      return to(state, inPhase(stage.name, "running", again), [
        startRun(
          state,
          runName(state),
          attempt,
          state.feedback ?? [],
          mayAsk(stage, state, options),
        ),
      ]);
    }

    case "ticket.taken": {
      const why = whyNotTaken(state, stage);
      if (why !== undefined) return ignore(state, why);
      const { reason: _, ...rest } = state;
      return to(
        state,
        {
          ...rest,
          phase: "taken",
          status: "waiting",
          takenBy: event.by,
          authors: [...new Set([...(state.authors ?? []), event.by])],
          reason: `${event.by} works on the branch by hand`,
        },
        [],
      );
    }

    case "ticket.given_back": {
      if (state.phase !== "taken" || stage?.kind !== "agent") {
        return ignore(state, "nobody has taken the ticket over");
      }
      // A new round of the stage, as after a gate, but not counted as one: nothing was rejected.
      return enter(config, state, stage, state.rework, event.feedback);
    }

    default:
      // Events come from storage and other components: an unknown one must not break a ticket.
      return ignore(state, `unknown event ${String((event as { type?: unknown }).type)}`);
  }
}

/**
 * Why a developer may not take the ticket over now, if not. Only a stage in
 * which an agent writes the code, once its work is over: at its gate, when
 * it is blocked, or when the agent asks. Giving it back runs the stage again,
 * so that what they did is published, reviewed and decided like the agent's work.
 */
export function whyNotTaken(state: TicketState, stage: Stage | undefined): string | undefined {
  if (state.status === "done" || state.status === "cancelled")
    return `the ticket is ${state.status}`;
  if (state.phase === "taken") return `${state.takenBy ?? "someone"} has taken it over already`;
  if (stage?.kind !== "agent" || stage.verifies) {
    return "only a stage in which an agent writes the code can be taken over";
  }
  if (state.phase !== "gate" && state.phase !== "blocked" && state.phase !== "question") {
    return "wait until the stage waits for a decision, an answer or a retry";
  }
  return undefined;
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
