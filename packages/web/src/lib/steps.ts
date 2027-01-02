import type { TicketDetailView } from "@nightmill/server/api";

/**
 * Where a step stands: finished, passed over without work, being worked on,
 * waiting for a person, stuck, still to come, or never reached because the
 * ticket ended before.
 */
export type StepState =
  "done" | "skipped" | "working" | "waiting" | "failed" | "next" | "unreached";

export interface Step {
  name: string;
  kind: NonNullable<TicketDetailView["pipeline"]>[number]["kind"];
  state: StepState;
  /** What happened there, or happens now, in a few words. */
  status: string;
  /** Figures: runs, failed runs, rounds sent back, cost. */
  details: string[];
  /** For a deploy stage: its environments, each with where it stands. */
  environments: { name: string; state: StepState }[];
}

const PHASE_TEXT: Record<string, [StepState, string]> = {
  running: ["working", "The agent works"],
  publishing: ["working", "Publishing the change"],
  reviewing: ["working", "An agent reviews it"],
  assessing: ["working", "Rating the risk"],
  merging: ["working", "Merging once the checks pass"],
  gate: ["waiting", "Waits for a review"],
  question: ["waiting", "The agent asks something"],
  manual: ["waiting", "Waits for a person to do it"],
  taken: ["waiting", "Taken over by a person"],
  blocked: ["failed", "Stuck: needs a person"],
};

/** Where a `merge` stage stands while the ticket is at it. */
const MERGE_TEXT: Record<string, [StepState, string]> = {
  merge: ["waiting", "Ready: merge the pull request"],
  merging: ["working", "nightmill merges it once the checks pass"],
};

/** A stage that runs side by side with others, by how far its run is. */
const ALONGSIDE_TEXT: Record<"running" | "passed" | "failed", [StepState, string]> = {
  running: ["working", "Running alongside"],
  passed: ["done", "Passed, waits for the others"],
  failed: ["failed", "Found problems"],
};

const times = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The ticket's way through its pipeline, one step per stage and a last one for
 * the merge: what is done, what happens now, what comes, and what was left out.
 */
export function stepsOf(ticket: TicketDetailView): Step[] {
  const pipeline = ticket.pipeline ?? [];
  if (pipeline.length === 0) return [];
  const current = pipeline.findIndex(({ name }) => name === ticket.stage);
  const merged = ticket.history.some(({ event }) => event.type === "change.merged");
  const ended = ticket.status === "done" || ticket.status === "cancelled";
  const stageOf = (name: string) => name.split(".")[0];
  // The last stage anything happened in: an ended ticket went no further.
  const touched = new Set([
    ...ticket.runs.map(({ stage }) => stageOf(stage)),
    ...ticket.history.flatMap(({ stage }) => (stage ? [stageOf(stage)] : [])),
  ]);
  const reached = ended
    ? pipeline.reduce((last, { name }, index) => (touched.has(name) ? index : last), -1)
    : current;

  const steps: Step[] = pipeline.map((stage, index) => {
    const runs = ticket.runs.filter((run) => stageOf(run.stage) === stage.name);
    const events = ticket.history.filter(
      ({ stage: at, event }) => (at ?? ("stage" in event ? event.stage : undefined)) === stage.name,
    );
    const decisions = events.flatMap(({ event, actor }) =>
      event.type === "gate.decided" ? [{ decision: event.decision, by: actor }] : [],
    );
    const failed = runs.filter(({ status }) => status === "failed").length;
    const sentBack = decisions.filter(({ decision }) => decision === "rejected").length;
    const cost = runs.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0);
    const details = [
      ...(runs.length > 1 ? [times(runs.length, "run", "runs")] : []),
      ...(failed > 0 ? [`${failed} failed`] : []),
      ...(sentBack > 0 ? [`sent back ${sentBack === 1 ? "once" : `${sentBack} times`}`] : []),
    ];
    if (cost > 0) details.push(`$${(cost / 1_000_000).toFixed(2)}`);

    let state: StepState;
    let status: string;
    const isCurrent = index === current && !ended;
    if (isCurrent) {
      [state, status] = PHASE_TEXT[ticket.phase ?? ""] ?? ["working", "In progress"];
      if (stage.kind === "merge")
        [state, status] = MERGE_TEXT[ticket.phase ?? ""] ?? [state, status];
      else if (ticket.phase === "merge" || ticket.phase === "merging")
        [state, status] = ["done", "Passed"];
    } else if (index <= reached || (ended && index < current)) {
      const approval = decisions.findLast(({ decision }) => decision === "approved");
      const unchanged = events.some(
        ({ event }) => event.type === "run.succeeded" && event.unchanged === true,
      );
      state = touched.has(stage.name) || (stage.kind === "merge" && merged) ? "done" : "skipped";
      status =
        stage.kind === "merge" && merged
          ? "Merged"
          : !touched.has(stage.name)
            ? stage.skipped === undefined
              ? "Skipped"
              : `Skipped: ${stage.skipped.replaceAll("`", "")}`
            : unchanged
              ? "Nothing to change"
              : approval
                ? approval.by.type === "user"
                  ? `Approved by ${approval.by.name}`
                  : "Approved"
                : "Passed";
      // It only tells, and leaves no trace but the message: reached, it was sent.
      if (stage.kind === "notify" && stage.skipped === undefined)
        [state, status] = ["done", "Sent"];
      if (ticket.status === "cancelled" && index === reached) {
        [state, status] = ["unreached", "Stopped here"];
      }
    } else if (ended) {
      state = ticket.status === "cancelled" ? "unreached" : "skipped";
      status = ticket.status === "cancelled" ? "Not reached" : merged ? "Merged before" : "Skipped";
    } else {
      state = "next";
      status = index === current + 1 ? "Next" : "Later";
    }

    // Stages side by side run at once, each with its own progress.
    if (stage.alongside !== undefined && !ended) {
      [state, status] = ALONGSIDE_TEXT[stage.alongside];
    }

    const at = stage.environments.indexOf(ticket.environment ?? "");
    const environments = stage.environments.map((name, position) => ({
      name,
      state:
        state === "done"
          ? ("done" as const)
          : isCurrent && at >= 0
            ? position < at
              ? ("done" as const)
              : position === at
                ? state
                : ("next" as const)
            : state === "working" || state === "waiting" || state === "failed"
              ? ("next" as const)
              : state,
    }));
    return { name: stage.name, kind: stage.kind, state, status, details, environments };
  });

  // The last step: the pull request is merged, or not; unless the flow merges at a stage of its own.
  const merges = pipeline.some(({ kind }) => kind === "merge");
  if (
    !merges &&
    (ticket.change !== null || ticket.phase === "merge" || ticket.phase === "merging")
  ) {
    const [state, status]: [StepState, string] = merged
      ? ["done", "Merged"]
      : ticket.phase === "merge"
        ? ["waiting", "Ready: merge the pull request"]
        : ticket.phase === "merging"
          ? ["working", "nightmill merges it once the checks pass"]
          : ticket.status === "cancelled"
            ? ["unreached", "Not merged"]
            : ticket.status === "done"
              ? ["skipped", "Not merged"]
              : ["next", "After the last stage"];
    steps.push({ name: "Merge", kind: "merge", state, status, details: [], environments: [] });
  }
  return steps;
}
