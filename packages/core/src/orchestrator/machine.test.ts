import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../factory/config.js";
import { parseFactoryYaml } from "../factory/parse.js";
import { replayPipeline } from "../factory/replay.js";
import { END, START } from "../flow/graph.js";
import {
  answersFeedback,
  type Command,
  conflictFeedback,
  DEFAULT_OPTIONS,
  decide,
  INITIAL_STATE,
  MAX_PATHS,
  replay,
  type TicketEvent,
  type TicketState,
  whyNotTaken,
} from "./machine.js";

function factory(yaml: string): FactoryConfig {
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

/** The Phase 1 pipeline: one agent stage, reviewed in the pull request. */
const phase1 = factory("stages:\n  implement: { agent: developer, gate: review }\n");

/** Applies events in order and collects every command. */
function run(config: FactoryConfig, events: TicketEvent[], start: TicketState = INITIAL_STATE) {
  let state = start;
  const commands: Command[] = [];
  const ignored: string[] = [];
  for (const event of events) {
    const transition = decide(config, state, event, { maxAttempts: 2, maxReworkRounds: 2 });
    state = transition.state;
    commands.push(...transition.commands);
    if (transition.ignored) ignored.push(`${event.type}: ${transition.ignored}`);
  }
  return { state, commands, ignored };
}

const ref = (attempt: number, stage = "implement") => ({ stage, attempt });

describe("the Phase 1 pipeline: ticket to pull request", () => {
  it("runs, publishes and waits for the review, then for the merge, and is done once merged", () => {
    const approved = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
    ]);
    expect(approved.ignored).toEqual([]);
    expect(approved.commands).toEqual([
      { type: "start-run", ...ref(1), feedback: [] },
      { type: "report", status: "running", stage: "implement" },
      { type: "publish", ...ref(1) },
      { type: "report", status: "waiting", stage: "implement" },
    ]);
    // Approved, its pull request is still open: a person merges it.
    expect(approved.state).toMatchObject({ status: "waiting", stage: "implement", phase: "merge" });
    const { state, commands } = run(phase1, [{ type: "change.merged" }], approved.state);
    expect(commands).toEqual([{ type: "report", status: "done" }]);
    expect(state).toEqual({ status: "done", attempt: 0, tries: 0, rework: 0 });
  });

  it("may still be sent back while it waits for the merge, and ends when it is closed", () => {
    const ready = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
    ]).state;
    const decided = { type: "gate.decided" as const, stage: "implement", feedback: [] };
    const again = run(phase1, [{ ...decided, decision: "approved" }], ready);
    expect(again.ignored).toEqual(["gate.decided: the stage is not waiting for a decision"]);
    expect(run(phase1, [{ ...decided, decision: "rejected" }], ready).state).toMatchObject({
      phase: "running",
      rework: 1,
    });
    expect(run(phase1, [{ type: "change.closed" }], ready).state.status).toBe("cancelled");
  });

  it("is done at once when there was nothing to publish", () => {
    const { state } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1), unchanged: true },
    ]);
    expect(state.status).toBe("done");
  });

  it("reworks the same stage with the review comments when changes are requested", () => {
    const feedback = [{ author: "alice", body: "Use 204.", path: "src/a.ts", line: 3 }];
    const { state, commands } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
      { type: "gate.decided", stage: "implement", decision: "rejected", feedback },
    ]);
    // A new run number, so late events of the first run cannot be mistaken for it.
    expect(commands.at(-2)).toEqual({ type: "start-run", ...ref(2), feedback });
    // Back to running: the tracker hears about it.
    expect(commands.at(-1)).toEqual({ type: "report", status: "running", stage: "implement" });
    expect(state).toMatchObject({
      phase: "running",
      attempt: 2,
      tries: 1,
      rework: 1,
      status: "running",
    });
    expect(decide(phase1, state, { type: "run.succeeded", ...ref(1) }).ignored).toBe(
      "not the current run",
    );
  });

  it("gives each rework round its own tries", () => {
    const { state, commands } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.failed", ...ref(1), reason: "timeout" },
      { type: "run.succeeded", ...ref(2) },
      { type: "change.published", ...ref(2) },
      { type: "gate.decided", stage: "implement", decision: "rejected", feedback: [] },
      { type: "run.failed", ...ref(3), reason: "timeout" },
    ]);
    // The round's first run failed: it may run once more, as run 4.
    expect(
      commands.filter((c) => c.type === "start-run").map((c) => "attempt" in c && c.attempt),
    ).toEqual([1, 2, 3, 4]);
    expect(state).toMatchObject({ phase: "running", attempt: 4, tries: 2, rework: 1 });
    const blocked = decide(phase1, state, { type: "run.failed", ...ref(4), reason: "timeout" });
    expect(blocked.state).toMatchObject({ phase: "blocked", reason: "run 4 failed: timeout" });
  });

  it("gives every run of a rework round the review comments", () => {
    const feedback = [{ author: "alice", body: "Use 204." }];
    const starts = (events: TicketEvent[]) =>
      run(phase1, [
        { type: "ticket.imported" },
        { type: "run.succeeded", ...ref(1) },
        { type: "change.published", ...ref(1) },
        { type: "gate.decided", stage: "implement", decision: "rejected", feedback },
        ...events,
      ]).commands.flatMap((c) => (c.type === "start-run" ? [c.feedback] : []));
    // Tried again by itself, and after that by a human.
    const failed = (attempt: number): TicketEvent => ({
      type: "run.failed",
      ...ref(attempt),
      reason: "x",
    });
    expect(starts([failed(2), failed(3), { type: "ticket.retried" }])).toEqual([
      [],
      feedback,
      feedback,
      feedback,
    ]);
    expect(
      starts([{ type: "run.held", ...ref(2), reason: "no budget" }, { type: "ticket.retried" }]),
    ).toEqual([[], feedback, feedback]);
    // The next round has its own.
    const other = [{ author: "bob", body: "Rename it." }];
    expect(
      starts([
        { type: "run.succeeded", ...ref(2) },
        { type: "change.published", ...ref(2) },
        { type: "gate.decided", stage: "implement", decision: "rejected", feedback: other },
        failed(3),
      ]),
    ).toEqual([[], feedback, other, other]);
  });

  it("stops reworking after the limit and leaves it to a human", () => {
    const round = (attempt: number): TicketEvent[] => [
      { type: "run.succeeded", ...ref(attempt) },
      { type: "change.published", ...ref(attempt) },
      { type: "gate.decided", stage: "implement", decision: "rejected", feedback: [] },
    ];
    const { state, commands } = run(phase1, [
      { type: "ticket.imported" },
      ...round(1),
      ...round(2),
      ...round(3),
    ]);
    expect(commands.filter((c) => c.type === "start-run")).toHaveLength(3);
    expect(state).toMatchObject({
      phase: "gate",
      status: "waiting",
      rework: 2,
      reason: "the gate sent the stage back 2 times",
    });
    // A human may still approve, or merge the change request as it is.
    expect(decide(phase1, state, { type: "change.merged" }).state.status).toBe("done");
  });

  it("retries a failed run once, then blocks until a human retries", () => {
    const { state, commands } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.failed", ...ref(1), reason: "timeout" },
      { type: "run.failed", ...ref(2), reason: "out-of-memory" },
    ]);
    expect(
      commands.filter((c) => c.type === "start-run").map((c) => "attempt" in c && c.attempt),
    ).toEqual([1, 2]);
    expect(state).toMatchObject({
      phase: "blocked",
      status: "waiting",
      failed: "running",
      reason: "run 2 failed: out-of-memory",
    });
    const retried = decide(phase1, state, { type: "ticket.retried" });
    expect(retried.commands[0]).toEqual({ type: "start-run", ...ref(3), feedback: [] });
    expect(retried.state).toMatchObject({ phase: "running", attempt: 3 });
    expect(retried.state.reason).toBeUndefined();
  });

  it("ends without a publication if there was nothing to do", () => {
    const { state, commands } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1), unchanged: true },
    ]);
    expect(state.status).toBe("done");
    expect(commands.map((c) => c.type)).toEqual(["start-run", "report", "report"]);
  });

  it("holds a run that may not start, without counting it as a try", () => {
    const held = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.held", ...ref(1), reason: "no budget" },
    ]);
    expect(held.state).toMatchObject({
      phase: "blocked",
      status: "waiting",
      held: true,
      tries: 0,
      reason: "no budget",
    });
    expect(held.commands.filter((c) => c.type === "start-run")).toHaveLength(1);

    const resumed = run(phase1, [{ type: "ticket.retried" }], held.state);
    expect(resumed.commands[0]).toEqual({ type: "start-run", ...ref(2), feedback: [] });
    expect(resumed.state.held).toBeUndefined();
    // Still has both of its tries.
    const failed = run(phase1, [{ type: "run.failed", ...ref(2), reason: "x" }], resumed.state);
    expect(failed.state).toMatchObject({ phase: "running", attempt: 3 });
    expect(
      decide(phase1, resumed.state, { type: "run.held", ...ref(1), reason: "late" }).ignored,
    ).toBe("not the current run");
  });

  it("holds a run for a person, who lets it go on by trying again", () => {
    const held = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.held", ...ref(1), reason: "the cost limit", person: true },
    ]);
    expect(held.state).toMatchObject({ phase: "blocked", status: "waiting", tries: 0 });
    expect(held.state.held).toBeUndefined();
    const resumed = run(phase1, [{ type: "ticket.retried" }], held.state);
    expect(resumed.commands[0]).toEqual({ type: "start-run", ...ref(2), feedback: [] });
  });

  it("publishes again, without a new run, when a human retries a failed publication", () => {
    const { state } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.publish_failed", ...ref(1), reason: "push rejected" },
    ]);
    expect(state).toMatchObject({ phase: "blocked", failed: "publishing" });
    const retried = decide(phase1, state, { type: "ticket.retried" });
    expect(retried.commands).toEqual([
      { type: "publish", ...ref(1) },
      { type: "report", status: "running", stage: "implement" },
    ]);
  });

  it("ignores events of earlier runs", () => {
    const { state, ignored } = run(phase1, [
      { type: "ticket.imported" },
      { type: "run.failed", ...ref(1), reason: "x" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(2) },
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
    ]);
    expect(ignored).toEqual([
      "run.succeeded: not the current run",
      "change.published: not the current publication",
      "gate.decided: the stage is not waiting for a decision",
    ]);
    expect(state).toMatchObject({ phase: "running", attempt: 2 });
  });

  it("cancels the active run when the ticket is cancelled or its change request closed", () => {
    const started = run(phase1, [{ type: "ticket.imported" }]).state;
    expect(decide(phase1, started, { type: "ticket.cancelled" }).commands).toEqual([
      { type: "cancel-run", ...ref(1) },
      { type: "report", status: "cancelled", stage: "implement" },
    ]);
    const closed = decide(phase1, started, { type: "change.closed" });
    expect(closed.state).toMatchObject({
      status: "cancelled",
      reason: "the change request was closed",
    });
    expect(decide(phase1, closed.state, { type: "ticket.retried" }).ignored).toBe(
      "the ticket is cancelled",
    );
  });

  it("is done when the change request is merged, whatever stage it is in", () => {
    const started = run(phase1, [{ type: "ticket.imported" }]).state;
    const merged = decide(phase1, started, { type: "change.merged" });
    expect(merged.state.status).toBe("done");
    expect(merged.commands[0]).toEqual({ type: "cancel-run", ...ref(1) });
  });

  it("starts only once", () => {
    const { ignored } = run(phase1, [{ type: "ticket.imported" }, { type: "ticket.imported" }]);
    expect(ignored).toEqual(["ticket.imported: the ticket has started already"]);
  });
});

describe("longer pipelines", () => {
  const pipeline = factory(`stages:
  plan: { agent: planner, gate: auto }
  implement: { agent: developer, gate: review }
  signoff: { gate: manual }
  tests: { suites: [unit], gate: auto }
`);

  it("passes auto gates at once and waits at the others", () => {
    const { state, commands } = run(pipeline, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "plan") },
      { type: "change.published", ...ref(1, "plan") },
    ]);
    expect(
      commands.filter((c) => c.type === "start-run").map((c) => "stage" in c && c.stage),
    ).toEqual(["plan", "implement"]);
    expect(state).toMatchObject({ stage: "implement", phase: "running" });
  });

  it("hands manual stages and not yet automated stages to humans", () => {
    const atSignoff = run(pipeline, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "plan") },
      { type: "change.published", ...ref(1, "plan") },
      { type: "run.succeeded", ...ref(1, "implement") },
      { type: "change.published", ...ref(1, "implement") },
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
    ]).state;
    expect(atSignoff).toMatchObject({ stage: "signoff", phase: "manual", status: "waiting" });
    expect(
      decide(pipeline, atSignoff, {
        type: "gate.decided",
        stage: "signoff",
        decision: "rejected",
        feedback: [],
      }).ignored,
    ).toBe("a stage done by a human is not sent back");

    const atTests = decide(pipeline, atSignoff, {
      type: "gate.decided",
      stage: "signoff",
      decision: "approved",
      feedback: [],
    }).state;
    expect(atTests).toMatchObject({
      stage: "tests",
      phase: "manual",
      reason:
        "the suites have no `command` under `suites` in factory.yaml: a human runs the tests and approves",
    });
    const done = decide(pipeline, atTests, {
      type: "gate.decided",
      stage: "tests",
      decision: "approved",
      feedback: [],
    });
    expect(done.state.phase).toBe("merge");
  });
});

describe("deploy stages", () => {
  const pipeline = (autoMerge = false) =>
    factory(`risk: { autoMerge: ${autoMerge} }
stages:
  implement: { agent: developer, gate: auto }
  deploy:
    environments:
      staging: { command: ./deploy.sh staging, check: curl -f https://staging.example.com, gate: auto }
      qa: { gate: manual }
      production: { command: ./deploy.sh production, gate: review }
`);
  const deployed = (config: FactoryConfig) =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: { level: "low", reasons: [] } },
    ]);
  const decided = (decision: "approved" | "rejected"): TicketEvent => ({
    type: "gate.decided",
    stage: "deploy",
    decision,
    feedback: [],
  });

  it("deploy to the environments in order, each through its own gate", () => {
    const config = pipeline();
    const start = deployed(config);
    expect(start.state).toMatchObject({
      stage: "deploy",
      phase: "running",
      environment: "staging",
      attempt: 1,
    });
    expect(start.commands).toContainEqual({
      type: "start-run",
      stage: "deploy.staging",
      attempt: 1,
      feedback: [],
    });

    const atQa = run(
      config,
      [{ type: "run.succeeded", stage: "deploy.staging", attempt: 1 }],
      start.state,
    );
    expect(atQa.state).toMatchObject({
      phase: "manual",
      environment: "qa",
      reason: "a human deploys to qa: it has no `command` or `pipeline` in factory.yaml",
    });
    const atProduction = run(config, [decided("rejected"), decided("approved")], atQa.state);
    expect(atProduction.ignored).toEqual([
      "gate.decided: a stage done by a human is not sent back",
    ]);
    expect(atProduction.state).toMatchObject({
      phase: "running",
      environment: "production",
      attempt: 2,
    });
    expect(atProduction.commands).toContainEqual({
      type: "start-run",
      stage: "deploy.production",
      attempt: 2,
      feedback: [],
    });

    // An old run's news is not the current one's.
    const stale = run(
      config,
      [{ type: "run.succeeded", stage: "deploy.staging", attempt: 1 }],
      atProduction.state,
    );
    expect(stale.ignored).toEqual(["run.succeeded: not the current run"]);
    const waiting = run(
      config,
      [{ type: "run.succeeded", stage: "deploy.production", attempt: 2 }],
      atProduction.state,
    );
    expect(waiting.state).toMatchObject({
      phase: "gate",
      environment: "production",
      reason: "deployed to production",
    });
    const done = run(config, [decided("approved")], waiting.state);
    expect(done.state).toMatchObject({ status: "waiting", phase: "merge" });
  });

  it("stop for a human when a deployment fails, and deploy again on a retry", () => {
    const config = pipeline();
    const failed = run(
      config,
      [{ type: "run.failed", stage: "deploy.staging", attempt: 1, reason: "the check failed" }],
      deployed(config).state,
    );
    expect(failed.state).toMatchObject({
      phase: "blocked",
      environment: "staging",
      reason: "deploying to staging failed: the check failed",
    });
    const again = run(config, [{ type: "ticket.retried" }], failed.state);
    expect(again.state).toMatchObject({ phase: "running", environment: "staging", attempt: 2 });
    expect(again.commands).toContainEqual({
      type: "start-run",
      stage: "deploy.staging",
      attempt: 2,
      feedback: [],
    });
    const cancelled = run(config, [{ type: "ticket.cancelled" }], again.state);
    expect(cancelled.commands).toContainEqual({
      type: "cancel-run",
      stage: "deploy.staging",
      attempt: 2,
    });
  });

  it("leave the merge to a human who approved an environment before", () => {
    const config = factory(`risk: { autoMerge: true }
stages:
  implement: { agent: developer, gate: auto }
  deploy:
    environments:
      qa: { gate: manual }
      production: { command: ./deploy.sh, gate: auto }
`);
    const atQa = deployed(config).state;
    expect(atQa).toMatchObject({ phase: "manual", environment: "qa" });
    const atProduction = run(config, [decided("approved")], atQa).state;
    expect(atProduction).toMatchObject({ approved: true, environment: "production" });
    const end = run(
      config,
      [{ type: "run.succeeded", stage: "deploy.production", attempt: 1 }],
      atProduction,
    );
    expect(end.state).toMatchObject({ status: "waiting", phase: "merge" });
  });

  it("merge after the last environment only if its gate is auto", () => {
    const config = factory(`risk: { autoMerge: true }
stages:
  implement: { agent: developer, gate: auto }
  deploy: { environments: { staging: { command: ./deploy.sh, gate: auto } } }
`);
    const start = deployed(config);
    const end = run(
      config,
      [{ type: "run.succeeded", stage: "deploy.staging", attempt: 1 }],
      start.state,
    );
    expect(end.state).toMatchObject({ phase: "merging", status: "running" });
  });
});

describe("test stages", () => {
  const tested = (gate: string) =>
    factory(`suites:
  unit: { command: pnpm test }
stages:
  implement: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: ${gate} }
`);
  const toTests = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ] satisfies TicketEvent[];

  it("run their suites, and pass the gate as it says", () => {
    const auto = run(tested("auto"), toTests);
    expect(auto.state).toMatchObject({ stage: "tests", phase: "running", attempt: 1 });
    expect(auto.commands).toContainEqual({
      type: "start-run",
      stage: "tests",
      attempt: 1,
      feedback: [],
    });
    expect(
      run(tested("auto"), [
        ...toTests,
        { type: "run.succeeded", ...ref(1, "tests"), unchanged: true },
      ]).state.status,
    ).toBe("waiting");
    expect(
      run(tested("review"), [
        ...toTests,
        { type: "run.succeeded", ...ref(1, "tests"), unchanged: true },
      ]).state,
    ).toMatchObject({ stage: "tests", phase: "gate", reason: "the tests passed" });
  });

  it("send the work back with what failed, and leave it to a human after a few rounds", () => {
    const failed = (attempt: number) =>
      ({ type: "run.failed", ...ref(attempt, "tests"), reason: "1 test failed" }) as const;
    const back = run(tested("auto"), [...toTests, failed(1)]);
    // The stage sent back to keeps counting its runs.
    expect(back.state).toMatchObject({
      stage: "implement",
      phase: "running",
      attempt: 2,
      tested: 1,
    });
    const [start] = back.commands.filter((command) => command.type === "start-run").slice(-1);
    expect(start).toMatchObject({ stage: "implement", attempt: 2 });
    expect(start?.type === "start-run" && start.feedback[0]?.body).toContain("1 test failed");

    const twice = run(tested("auto"), [
      ...toTests,
      failed(1),
      { type: "run.succeeded", ...ref(2) },
      { type: "change.published", ...ref(2) },
      failed(2),
      { type: "run.succeeded", ...ref(3) },
      { type: "change.published", ...ref(3) },
    ]);
    expect(twice.state).toMatchObject({ stage: "tests", phase: "running", attempt: 3, tested: 2 });
    const blocked = decide(tested("auto"), twice.state, failed(3));
    expect(blocked.state).toMatchObject({ stage: "tests", phase: "blocked" });
    expect(blocked.state.reason).toBe("the tests failed after 2 rounds of fixing: 1 test failed");
    // A human retries the tests.
    const retried = decide(tested("auto"), blocked.state, { type: "ticket.retried" });
    expect(retried.commands).toContainEqual({
      type: "start-run",
      stage: "tests",
      attempt: 4,
      feedback: [],
    });
  });

  it("merge by themselves as the last gate, if the project merges by itself", () => {
    const config = factory(`suites:
  unit: { command: pnpm test }
risk: { autoApprove: medium, autoMerge: true }
stages:
  implement: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
`);
    const risk = { level: "low" as const, reasons: [] };
    const passed = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk },
      { type: "run.succeeded", ...ref(1, "tests"), unchanged: true },
    ]);
    expect(passed.state).toMatchObject({ stage: "tests", phase: "merging", status: "running" });
    // Until it is merged, a review may still object: a human decides then.
    const objected = run(
      config,
      [{ type: "gate.decided", stage: "tests", decision: "rejected", feedback: [] }],
      passed.state,
    );
    expect(objected.state).toMatchObject({
      phase: "gate",
      status: "waiting",
      reason: "a review asks for changes",
    });
  });

  it("leave the merge to a human who approved the work", () => {
    const config = factory(`suites:
  unit: { command: pnpm test }
risk: { autoApprove: medium, autoMerge: true }
stages:
  plan: { agent: planner, gate: review }
  implement: { agent: developer, gate: review }
  tests: { suites: [unit], gate: auto }
`);
    const risk = { level: "high" as const, reasons: [] };
    const atImplementGate = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "plan") },
      { type: "change.published", ...ref(1, "plan"), risk },
      { type: "gate.decided", stage: "plan", decision: "approved", feedback: [] },
      { type: "run.succeeded", ...ref(1) },
      // New work: the plan's approval does not count for it.
      { type: "change.published", ...ref(1), risk },
    ]).state;
    expect(atImplementGate).toMatchObject({ stage: "implement", phase: "gate" });
    expect(atImplementGate).not.toHaveProperty("approved");
    const tested = run(
      config,
      [
        { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
        { type: "run.succeeded", ...ref(1, "tests"), unchanged: true },
      ],
      atImplementGate,
    );
    // Ready, with the pull request for the human to merge.
    expect(tested.state).toMatchObject({ status: "waiting", phase: "merge" });
    expect(tested.commands).not.toContainEqual(expect.objectContaining({ phase: "merging" }));
  });

  it("stay with a human while a suite has no command", () => {
    const config = factory(`suites:
  unit: { command: pnpm test }
stages:
  implement: { agent: developer, gate: auto }
  tests: { suites: [unit, e2e], gate: auto }
`);
    expect(config.stages[1]).not.toHaveProperty("run");
    expect(run(config, toTests).state).toMatchObject({ stage: "tests", phase: "manual" });
  });
});

describe("verification stages", () => {
  const verified = (gate: string) =>
    factory(`stages:
  implement: { agent: developer, gate: auto }
  verify: { agent: qa, verifies: true, gate: ${gate} }
`);
  const toVerify = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ] satisfies TicketEvent[];
  const verdict = (approved: boolean) => ({
    type: "run.succeeded" as const,
    ...ref(1, "verify"),
    review: {
      approved,
      feedback: [],
      criteria: [
        {
          text: "Shows the currency",
          met: approved ? ("yes" as const) : ("no" as const),
          evidence: "tried it",
        },
      ],
      verification: true as const,
    },
  });

  it("pass the gate when the criteria are met", () => {
    expect(run(verified("auto"), [...toVerify, verdict(true)]).state.phase).toBe("merge");
    expect(run(verified("review"), [...toVerify, verdict(true)]).state).toMatchObject({
      stage: "verify",
      phase: "gate",
      reason: "the acceptance criteria are met",
    });
  });

  it("send what is not met back to the stage that does the work", () => {
    const back = run(verified("review"), [...toVerify, verdict(false)]);
    expect(back.state).toMatchObject({
      stage: "implement",
      phase: "running",
      attempt: 2,
      tested: 1,
    });
    const start = back.commands.filter((command) => command.type === "start-run").at(-1);
    expect(start?.type === "start-run" && start.feedback[0]?.body).toBe(
      "Stage `verify` checked the acceptance criteria. Not met yet:\n- Shows the currency (not met): tried it",
    );
  });

  it("leave it to a human without a verdict", () => {
    const { review: _, ...without } = verdict(true);
    expect(run(verified("auto"), [...toVerify, without]).state).toMatchObject({
      stage: "verify",
      phase: "gate",
      reason: "the verification gave no verdict",
    });
  });
});

describe("check stages", () => {
  const image = `ghcr.io/acme/scanner@sha256:${"a".repeat(64)}`;
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:
  implement: { agent: developer, gate: auto }
  secrets: { uses: org://secrets }
  ok: { kind: approval }
`,
    { stages: { secrets: { kind: "check", image } } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const config = result.config;
  const toCheck = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ] satisfies TicketEvent[];
  const finding = {
    author: "the check `secrets`",
    body: "high: An AWS key",
    path: "a.ts",
    line: 3,
  };
  const verdict = (approved: boolean) => ({
    type: "run.succeeded" as const,
    ...ref(1, "secrets"),
    review: { approved, feedback: approved ? [] : [finding] },
  });

  it("run once the work is published, and go on when nothing bad enough was found", () => {
    const at = run(config, toCheck);
    expect(at.state).toMatchObject({ stage: "secrets", phase: "running", attempt: 1 });
    expect(at.commands).toContainEqual({ type: "start-run", ...ref(1, "secrets"), feedback: [] });
    expect(run(config, [verdict(true)], at.state).state).toMatchObject({
      stage: "ok",
      phase: "gate",
    });
  });

  it("send the findings back to the stage that does the work", () => {
    const back = run(config, [...toCheck, verdict(false)]);
    expect(back.state).toMatchObject({ stage: "implement", phase: "running", attempt: 2 });
    const start = back.commands.filter((command) => command.type === "start-run").at(-1);
    expect(start?.type === "start-run" && start.feedback).toEqual([finding]);
  });

  it("leave it to a human without a verdict, and try again when the check could not run", () => {
    const { review: _, ...without } = verdict(true);
    expect(run(config, [...toCheck, without]).state).toMatchObject({
      stage: "secrets",
      phase: "gate",
      reason: "the check `secrets` gave no verdict",
    });
    const failed = { type: "run.failed" as const, ...ref(1, "secrets"), reason: "no result" };
    const again = run(config, [...toCheck, failed]);
    expect(again.commands.at(-1)).toEqual({
      type: "start-run",
      ...ref(2, "secrets"),
      feedback: [],
    });
    const twice = run(config, [{ ...failed, attempt: 2 }], again.state);
    expect(twice.state).toMatchObject({ stage: "secrets", status: "waiting" });
  });
});

describe("external stages", () => {
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:
  implement: { agent: developer, gate: auto }
  board: { uses: org://board }
  ok: { kind: approval }
`,
    {
      stages: {
        board: { kind: "external", url: "https://changes.example.com/hook", secret: "board" },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const config = result.config;
  const toAsk = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ] satisfies TicketEvent[];
  const why = { author: "The change board, at `board`", body: "Not during the freeze." };
  const answer = (approved: boolean) => ({
    type: "run.succeeded" as const,
    ...ref(1, "board"),
    review: { approved, feedback: approved ? [] : [why] },
  });

  it("ask the other system once the work is published, and go on when it approves", () => {
    const at = run(config, toAsk);
    expect(at.state).toMatchObject({ stage: "board", phase: "running", attempt: 1 });
    expect(at.commands).toContainEqual({ type: "start-run", ...ref(1, "board"), feedback: [] });
    expect(run(config, [answer(true)], at.state).state).toMatchObject({
      stage: "ok",
      phase: "gate",
    });
  });

  it("send the work back with why, when it rejects", () => {
    const back = run(config, [...toAsk, answer(false)]);
    expect(back.state).toMatchObject({ stage: "implement", phase: "running", attempt: 2 });
    const start = back.commands.filter((command) => command.type === "start-run").at(-1);
    expect(start?.type === "start-run" && start.feedback).toEqual([why]);
  });

  it("ask again once when no answer came, then leave it to a person", () => {
    const failed = { type: "run.failed" as const, ...ref(1, "board"), reason: "no answer in time" };
    const again = run(config, [...toAsk, failed]);
    expect(again.commands.at(-1)).toEqual({ type: "start-run", ...ref(2, "board"), feedback: [] });
    const twice = run(config, [{ ...failed, attempt: 2 }], again.state);
    expect(twice.state).toMatchObject({ stage: "board", status: "waiting" });
  });
});

describe("check stages side by side", () => {
  it("run together, and the findings of one send the work back", () => {
    const image = `ghcr.io/acme/scanner@sha256:${"a".repeat(64)}`;
    const result = parseFactoryYaml(
      `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:
  implement: { agent: developer, gate: auto }
  secrets: { uses: org://scan }
  licences: { uses: org://scan }
  ok: { kind: approval }
edges:
  - start -> implement
  - implement -> [secrets, licences]
  - "[secrets, licences] -> ok"
  - ok -> end
`,
      { stages: { scan: { kind: "check", image } } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const config = result.config;
    const at = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
    ]);
    expect(at.commands.filter(({ type }) => type === "start-run").slice(-2)).toEqual([
      { type: "start-run", ...ref(1, "secrets"), feedback: [] },
      { type: "start-run", ...ref(1, "licences"), feedback: [] },
    ]);
    const finding = { author: "the check `licences`", body: "high: GPL-3.0 in a dependency" };
    const back = run(
      config,
      [
        { type: "run.succeeded", ...ref(1, "secrets"), review: { approved: true, feedback: [] } },
        {
          type: "run.succeeded",
          ...ref(1, "licences"),
          review: { approved: false, feedback: [finding] },
        },
      ],
      at.state,
    );
    expect(back.state).toMatchObject({ stage: "implement", phase: "running", attempt: 2 });
    const start = back.commands.filter((command) => command.type === "start-run").at(-1);
    expect(start?.type === "start-run" && start.feedback).toEqual([finding]);
  });
});

describe("unknown events", () => {
  it("are ignored, not crashed on", () => {
    const state = run(phase1, [{ type: "ticket.imported" }]).state;
    const transition = decide(phase1, state, { type: "publish" } as unknown as TicketEvent);
    expect(transition).toEqual({ state, commands: [], ignored: "unknown event publish" });
  });
});

describe("event names", () => {
  it("fit the history table's format, so every event can be stored", () => {
    const events: TicketEvent["type"][] = [
      "ticket.imported",
      "run.succeeded",
      "run.failed",
      "run.held",
      "change.published",
      "change.publish_failed",
      "gate.decided",
      "change.merged",
      "change.closed",
      "ticket.retried",
      "ticket.cancelled",
    ];
    // The check constraint `ticket_events_type_format` in @nightmill/db.
    for (const type of events) expect(type).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });
});

describe("replay", () => {
  it("rebuilds the state from the ticket's history, skipping what did not apply", () => {
    const events: TicketEvent[] = [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
    ];
    expect(replay(phase1, events)).toEqual(run(phase1, events).state);
    expect(replay(phase1, events)).toMatchObject({ phase: "gate", status: "waiting" });
  });
});

describe("agent review", () => {
  const config = factory(
    "stages:\n  implement: { agent: developer, agentReview: { rounds: 1 } }\n  docs: { agent: developer }\n",
  );
  const review = (attempt: number) => ref(attempt, "implement.review");
  const feedback = [{ author: "review", body: "Wrong." }];
  const published = (attempt: number): TicketEvent[] => [
    { type: "run.succeeded", ...ref(attempt) },
    { type: "change.published", ...ref(attempt) },
  ];
  const start: TicketEvent[] = [{ type: "ticket.imported" }, ...published(1)];
  const refused = (attempt: number): TicketEvent => ({
    type: "run.succeeded",
    ...review(attempt),
    review: { approved: false, feedback },
  });

  it("comes before the gate", () => {
    const { state, commands } = run(config, start);
    expect(state).toMatchObject({ status: "running", phase: "reviewing", attempt: 1 });
    expect(commands.at(-1)).toEqual({ type: "start-run", ...review(1), feedback: [] });
    const approved: TicketEvent = {
      type: "run.succeeded",
      ...review(1),
      review: { approved: true, feedback: [] },
    };
    expect(run(config, [...start, approved]).state).toMatchObject({ phase: "gate", attempt: 1 });
  });

  it("sends the work back as often as it may, again after a human did", () => {
    const back = run(config, [...start, refused(1)]);
    expect(back.commands.at(-1)).toEqual({ type: "start-run", ...ref(2), feedback });
    expect(back.state).toMatchObject({ phase: "running", rework: 0, reviews: 1, tries: 1 });
    const asked = run(config, [...start, refused(1), ...published(2), refused(2)]);
    expect(asked.state).toMatchObject({
      phase: "gate",
      reason: "the agent review still asks for changes",
    });
    const rejected: TicketEvent = {
      type: "gate.decided",
      stage: "implement",
      decision: "rejected",
      feedback,
    };
    const again = run(config, [rejected, ...published(3), refused(3)], asked.state);
    expect(again.state).toMatchObject({ phase: "running", attempt: 4, rework: 1, reviews: 1 });
    expect(again.state.reason).toBeUndefined();
  });

  it("leaves it to a human if there is no review, and ignores one that is late", () => {
    for (const type of ["run.failed", "run.held"] as const) {
      const { state } = run(config, [...start, { type, ...review(1), reason: "why" }]);
      expect(state).toMatchObject({ phase: "gate", reason: "there is no agent review: why" });
      expect(run(config, [refused(1)], state).ignored).toHaveLength(1);
    }
  });

  it("is stopped with the ticket", () => {
    const { commands } = run(config, [...start, { type: "ticket.cancelled" }]);
    expect(commands).toContainEqual({ type: "cancel-run", ...review(1) });
  });
});

describe("replays", () => {
  const config = factory(`
risk: {}
stages:
  plan: { agent: planner }
  implement: { agent: developer, gate: review, network: npm }
`);
  const replay = {
    eval: "e",
    run: "r",
    ticket: "t",
    task: null,
    stage: "implement",
    model: "other/model",
    base: "b",
    start: "s",
    judge: true,
  };
  const start: TicketEvent[] = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ];

  it("repeat one stage with another model, judged by the usual one", () => {
    const pipeline = replayPipeline(config, replay);
    expect(pipeline.stages).toMatchObject([
      {
        name: "implement",
        model: "other/model",
        network: ["npm"],
        agentReview: { agent: "developer", model: "anthropic/claude-opus-5-5", rounds: 0 },
      },
    ]);
    expect(run(pipeline, start).state.phase).toBe("reviewing");
    expect(replayPipeline(config, { ...replay, stage: "gone" }).stages).toEqual([]);
  });

  it("never wait for a human", () => {
    const pipeline = replayPipeline(config, replay);
    const review = { type: "run.succeeded", ...ref(1, "implement.review") } as const;
    const rejected = { approved: false, feedback: [{ author: "x", body: "No." }] };
    expect(run(pipeline, [...start, { ...review, review: rejected }]).state.status).toBe("done");
    const failed = run(pipeline, [
      { type: "ticket.imported" },
      { type: "run.failed", ...ref(1), reason: "broken" },
    ]);
    expect(failed.state).toMatchObject({ status: "cancelled", reason: "broken" });
    const unjudged = replayPipeline(config, { ...replay, judge: false });
    expect(run(unjudged, start).state.status).toBe("done");
  });
});

describe("questions", () => {
  const asking = factory(
    "stages:\n  story: { agent: analyst, questions: true }\n  build: { agent: developer }\n",
  );
  const questions = [
    { question: "405 or 404?", options: ["405", "404"], assumption: "405" },
    { question: "Allow header?", options: ["yes", "no"] },
  ];
  const asked = (config = asking) =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.asked", ...ref(1, "story"), questions },
    ]);

  it("lets the agent ask, if the stage allows it, and runs it again with the answers", () => {
    const first = run(asking, [{ type: "ticket.imported" }]);
    expect(first.commands[0]).toEqual({
      type: "start-run",
      stage: "story",
      attempt: 1,
      feedback: [],
      ask: true,
    });
    const { state } = asked();
    expect(state).toMatchObject({
      status: "waiting",
      phase: "question",
      asked: 1,
      questions,
      reason: "the agent has questions",
    });
    const answers = answersFeedback(questions, ["405", ""], "alice");
    expect(answers[1]?.body).toBe(
      "You asked: Allow header?\n\nAnswer: (no answer: decide yourself)",
    );
    expect(
      decide(asking, state, { type: "questions.answered", stage: "story", attempt: 0, answers })
        .ignored,
    ).toBe("these are older questions");
    const answered = decide(asking, state, {
      type: "questions.answered",
      stage: "story",
      attempt: 1,
      answers,
    });
    expect(answered.state).toMatchObject({ phase: "running", attempt: 2, asked: 1 });
    expect(answered.state.questions).toBeUndefined();
    expect(answered.commands[0]).toEqual({
      type: "start-run",
      stage: "story",
      attempt: 2,
      feedback: answers,
      ask: true,
    });
    // The next stage starts without the answers, and may not ask.
    const next = run(
      asking,
      [
        { type: "run.succeeded", ...ref(2, "story") },
        { type: "change.published", ...ref(2, "story") },
        { type: "gate.decided", stage: "story", decision: "approved", feedback: [] },
      ],
      answered.state,
    );
    expect(next.commands.at(-2)).toEqual({
      type: "start-run",
      stage: "build",
      attempt: 1,
      feedback: [],
    });
  });

  it("stops offering questions after a few rounds", () => {
    let { state } = asked();
    for (const attempt of [2, 3]) {
      state = run(
        asking,
        [
          { type: "questions.answered", stage: "story", attempt: attempt - 1, answers: [] },
          { type: "run.asked", ...ref(attempt, "story"), questions },
        ],
        state,
      ).state;
    }
    expect(state).toMatchObject({ phase: "question", asked: 3 });
    const last = decide(asking, state, {
      type: "questions.answered",
      stage: "story",
      attempt: 3,
      answers: [],
    });
    expect(last.commands[0]).not.toHaveProperty("ask");
    const blocked = decide(asking, last.state, {
      type: "run.asked",
      ...ref(4, "story"),
      questions,
    }).state;
    expect(blocked).toMatchObject({ phase: "blocked", asked: 4 });
    expect(blocked.reason).toContain("asked again after 3 rounds of questions: 405 or 404?");
  });
});

describe("risk", () => {
  const pipeline = (risk: string) =>
    factory(`${risk}stages:\n  implement: { agent: developer, gate: auto }\n`);
  const risk = (level: "low" | "medium" | "high") => ({ level, reasons: [] });
  const publish = (config: FactoryConfig, level?: "low" | "medium" | "high") =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), ...(level && { risk: risk(level) }) },
    ]).state;

  it("makes auto gates wait for a human if it is too high, or not known", () => {
    const config = pipeline("risk: {}\n");
    expect(publish(config, "low").phase).toBe("merge");
    expect(publish(config, "medium")).toMatchObject({
      status: "waiting",
      phase: "gate",
      reason: "this change is of medium risk",
      risk: risk("medium"),
    });
    expect(publish(config)).toMatchObject({ phase: "gate" });
    const upToMedium = pipeline("risk: { autoApprove: medium }\n");
    expect(publish(upToMedium, "medium").phase).toBe("merge");
    expect(publish(upToMedium, "high").phase).toBe("gate");
  });

  const reviewed = (risk: string, stage = "") =>
    factory(`${risk}stages:\n  implement: { agent: developer, gate: review${stage} }\n`);

  it("approves at review gates too if the project wants that, but never high risk", () => {
    const config = reviewed("risk: { autoApprove: low }\n");
    expect(publish(config, "low").phase).toBe("merge");
    expect(publish(config, "medium")).toMatchObject({ phase: "gate" });
    expect(publish(reviewed("risk: { autoApprove: medium }\n"), "high").phase).toBe("gate");
    expect(publish(config)).toMatchObject({ phase: "gate" });
    expect(publish(reviewed("risk: {}\n"), "low")).toMatchObject({ phase: "gate" });
    const always = reviewed("risk: { autoApprove: medium }\n", ", autoApprove: false");
    expect(publish(always, "low")).toMatchObject({ phase: "gate" });
  });

  it("merges what passed the last gate by itself, unless somebody objects", () => {
    const config = reviewed("risk: { autoApprove: medium, autoMerge: true }\n");
    const merging = publish(config, "medium");
    expect(merging).toMatchObject({ status: "running", phase: "merging" });
    const next = (event: TicketEvent, from = merging) => run(config, [event], from).state;
    expect(next({ type: "change.merged" }).status).toBe("done");
    expect(next({ type: "ticket.cancelled" }).status).toBe("cancelled");
    const reason = "not merged: checks failed: e2e";
    const failed = next({ type: "change.merge_failed", reason });
    expect(failed).toMatchObject({ status: "waiting", phase: "gate", reason });
    const decided = { type: "gate.decided" as const, stage: "implement", feedback: [] };
    expect(next({ ...decided, decision: "approved" })).toEqual(merging);
    expect(next({ ...decided, decision: "rejected" })).toMatchObject({
      phase: "running",
      rework: 1,
    });
    // What a human approves is theirs to merge.
    const waiting = publish(config, "high");
    expect(next({ ...decided, decision: "approved" }, waiting).phase).toBe("merge");
    expect(next({ type: "change.merge_failed", reason }, waiting)).toEqual(waiting);
  });

  it("lets the stage resolve merge conflicts in another of the project's repositories", () => {
    const config = reviewed("risk: { autoApprove: medium, autoMerge: true }\n");
    const merging = publish(config, "medium");
    const conflict = (repository?: string) =>
      ({
        type: "change.merge_failed",
        reason: "not merged: it conflicts",
        conflict: { target: "main", ...(repository && { repository }) },
      }) as const;
    const first = decide(config, merging, conflict("lib"));
    const feedback = [conflictFeedback("main", "lib")];
    expect(first.state).toMatchObject({ target: "main", targetRepository: "lib", feedback });
    expect(first.commands).toEqual([
      {
        type: "start-run",
        stage: "implement",
        attempt: 2,
        feedback,
        target: "main",
        targetRepository: "lib",
      },
    ]);
    expect(feedback[0]?.body).toContain("its pull request in `lib` conflicts");
    expect(feedback[0]?.body).toContain("git merge nightmill/targets/lib/main");
    // A later conflict in the project's own repository is there.
    const resolved = run(
      config,
      [
        { type: "run.succeeded", ...ref(2) },
        { type: "change.published", ...ref(2), risk: risk("low") },
        conflict(),
      ],
      first.state,
    ).state;
    expect(resolved).toMatchObject({ target: "main", conflicts: 2 });
    expect(resolved.targetRepository).toBeUndefined();
  });

  it("lets the stage resolve merge conflicts, and rates the result again", () => {
    const config = reviewed("risk: { autoApprove: medium, autoMerge: true }\n");
    const merging = publish(config, "medium");
    const conflict = {
      type: "change.merge_failed",
      reason: "not merged: GitHub says: Pull Request is not mergeable",
      conflict: { target: "main" },
    } as const;
    const first = decide(config, merging, conflict);
    const feedback = [conflictFeedback("main")];
    expect(first.state).toMatchObject({
      phase: "running",
      attempt: 2,
      conflicts: 1,
      target: "main",
      feedback,
    });
    expect(first.commands).toEqual([
      { type: "start-run", stage: "implement", attempt: 2, feedback, target: "main" },
    ]);
    expect(feedback[0]?.body).toContain("git merge nightmill/target/main");
    // A second try of the round merges the branch too.
    const failed = decide(config, first.state, {
      type: "run.failed",
      ...ref(2),
      reason: "timeout",
    });
    expect(failed.commands).toEqual([
      { type: "start-run", stage: "implement", attempt: 3, feedback, target: "main" },
    ]);
    // The result is published and rated like any other work.
    const resolved = (level: "low" | "medium" | "high") =>
      run(
        config,
        [
          { type: "run.succeeded", ...ref(2) },
          { type: "change.published", ...ref(2), risk: risk(level) },
        ],
        first.state,
      ).state;
    expect(resolved("medium")).toMatchObject({ phase: "merging", conflicts: 1 });
    expect(resolved("high")).toMatchObject({
      phase: "gate",
      reason: "this change is of high risk",
    });
    // Up to `maxConflictRounds` times; then a human.
    const again = decide(config, resolved("medium"), conflict).state;
    expect(again).toMatchObject({ phase: "running", attempt: 3, conflicts: 2 });
    const third = run(
      config,
      [
        { type: "run.succeeded", ...ref(3) },
        { type: "change.published", ...ref(3), risk: risk("low") },
        conflict,
      ],
      again,
    ).state;
    expect(third).toMatchObject({
      phase: "gate",
      status: "waiting",
      reason: `${conflict.reason}; 2 runs did not resolve the conflicts`,
    });
    const never = { ...DEFAULT_OPTIONS, maxConflictRounds: 0 };
    expect(decide(config, merging, conflict, never).state).toMatchObject({
      phase: "gate",
      reason: conflict.reason,
    });
  });

  it("merges only after the last stage, and only change requests of its own", () => {
    const risk = "risk: { autoApprove: low, autoMerge: true }\n";
    const two = factory(`${risk}stages:\n  implement: { agent: a }\n  docs: { agent: a }\n`);
    expect(publish(two, "low")).toMatchObject({ stage: "docs", phase: "running" });
    const published = { type: "change.published", ...ref(1), theirs: true } as const;
    const { state } = run(reviewed(risk), [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { ...published, risk: { level: "low", reasons: [] } },
    ]);
    expect(state.status).toBe("done");
  });

  it("has an agent rate the change after its review, and asks a human without a rating", () => {
    const config = factory(
      "risk: { assess: agent, autoApprove: medium }\nstages:\n  implement: { agent: developer, agentReview: true }\n",
    );
    const review: TicketEvent = {
      type: "run.succeeded",
      ...ref(1, "implement.review"),
      review: { approved: true, feedback: [] },
    };
    const { state, commands } = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: risk("high") },
      review,
    ]);
    expect(state).toMatchObject({ status: "running", phase: "assessing" });
    expect(commands.at(-1)).toMatchObject({ type: "start-run", stage: "implement.risk" });
    const next = (event: TicketEvent) => run(config, [event], state);
    const rating = { ...ref(1, "implement.risk") };
    const rated = (level: "low" | "medium" | "high") =>
      next({ type: "run.succeeded", ...rating, risk: risk(level) }).state;
    expect(rated("medium").phase).toBe("merge");
    expect(rated("high")).toMatchObject({ phase: "gate", risk: risk("high") });
    expect(next({ type: "run.succeeded", ...rating }).state.phase).toBe("gate");
    expect(next({ type: "run.failed", ...rating, reason: "x" }).state).toMatchObject({
      phase: "gate",
      reason: "no agent has rated the risk: x",
    });
    expect(next({ type: "run.held", ...rating, reason: "x" }).state.phase).toBe("gate");
    expect(next({ type: "ticket.cancelled" }).commands).toContainEqual({
      type: "cancel-run",
      ...rating,
    });
  });

  it("changes nothing in a project that does not ask for it", () => {
    expect(publish(pipeline(""), "high").phase).toBe("merge");
  });

  it("counts after the agent review too, and is rated anew in each round", () => {
    const config = factory(
      "risk: {}\nstages:\n  implement: { agent: developer, agentReview: true, gate: auto }\n",
    );
    const reviewing = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: risk("high") },
    ]).state;
    const approved = { approved: true, feedback: [] };
    const review = { type: "run.succeeded", ...ref(1, "implement.review") } as const;
    const waiting = run(config, [{ ...review, review: approved }], reviewing).state;
    expect(waiting).toMatchObject({ phase: "gate", reason: "this change is of high risk" });
    const decide = (decision: "approved" | "rejected") =>
      run(config, [{ type: "gate.decided", stage: "implement", decision, feedback: [] }], waiting);
    expect(decide("approved").state.phase).toBe("merge");
    const again = decide("rejected").state;
    expect(again.phase).toBe("running");
    expect(again.risk).toBeUndefined();
  });
});

describe("taking a ticket over by hand", () => {
  const atGate: TicketEvent[] = [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ];

  it("waits for the developer, then runs the stage again from their work, through its gate", () => {
    const feedback = [{ author: "Ada", body: "I fixed the query; add the tests." }];
    const taken = run(phase1, [...atGate, { type: "ticket.taken", by: "Ada" }]);
    expect(taken.ignored).toEqual([]);
    expect(taken.state).toMatchObject({
      status: "waiting",
      phase: "taken",
      takenBy: "Ada",
      reason: "Ada works on the branch by hand",
    });
    // Meanwhile nobody decides, retries or takes it.
    const meanwhile = run(
      phase1,
      [
        { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
        { type: "ticket.retried" },
        { type: "ticket.taken", by: "Bo" },
      ],
      taken.state,
    );
    expect(meanwhile.state).toEqual(taken.state);
    expect(meanwhile.ignored).toHaveLength(3);

    const back = run(phase1, [{ type: "ticket.given_back", feedback }], taken.state);
    expect(back.ignored).toEqual([]);
    expect(back.commands).toEqual([
      { type: "start-run", ...ref(2), feedback },
      { type: "report", status: "running", stage: "implement" },
    ]);
    expect(back.state).toMatchObject({ phase: "running", attempt: 2, rework: 0 });
    expect(back.state.takenBy).toBeUndefined();
    // Who changed it by hand stays known, for approvals of four eyes.
    expect(back.state.authors).toEqual(["Ada"]);
    // Its work waits at the gate again.
    const decided = run(
      phase1,
      [
        { type: "run.succeeded", ...ref(2) },
        { type: "change.published", ...ref(2) },
      ],
      back.state,
    );
    expect(decided.state).toMatchObject({ phase: "gate", status: "waiting", attempt: 2 });
  });

  it("only of a stage whose agent writes the code, once its work is over", () => {
    const running = replay(phase1, [{ type: "ticket.imported" }]);
    expect(whyNotTaken(running, phase1.stages[0])).toMatch(/^wait until/);
    const tests = factory(
      "suites:\n  unit: { command: npm test }\nstages:\n  test: { suites: [unit] }\n",
    );
    expect(
      whyNotTaken(
        { ...INITIAL_STATE, status: "waiting", phase: "blocked", stage: "test" },
        tests.stages[0],
      ),
    ).toMatch(/^only a stage/);
    expect(whyNotTaken(replay(phase1, atGate), phase1.stages[0])).toBeUndefined();
    expect(run(phase1, [{ type: "ticket.given_back", feedback: [] }]).ignored).toEqual([
      "ticket.given_back: nobody has taken the ticket over",
    ]);
  });
});

describe("protected acceptance tests", () => {
  const pipeline = factory(`suites:
  acceptance: { command: pnpm test, hidden: true }
stages:
  implement: { agent: developer, gate: auto }
  acceptance: { suites: [acceptance], gate: auto }
`);

  it("send the work back without their output", () => {
    const { commands, state } = run(pipeline, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1) },
      {
        type: "run.failed",
        stage: "acceptance",
        attempt: 1,
        reason: "expected 42, got 41 in checkout.test.ts",
      },
    ]);
    const start = commands.filter((command) => command.type === "start-run").at(-1);
    const body = start?.type === "start-run" ? (start.feedback[0]?.body ?? "") : "";
    expect(body).toContain("The protected acceptance tests of stage `acceptance` failed");
    expect(body).not.toContain("checkout.test.ts");
    expect(JSON.stringify(state)).not.toContain("checkout.test.ts");
  });
});

describe("a ticket's flow", () => {
  const listed = factory(`stages:
  build: { agent: developer, gate: auto }
  docs: { agent: writer, gate: auto }
  tests: { suites: [unit], gate: auto }
suites:
  unit: { command: npm test }
`);
  // The tests come before the docs, whatever the list says; failed tests go back to build.
  const config: FactoryConfig = {
    ...listed,
    flow: {
      stages: ["build", "docs", "tests"],
      edges: [
        { from: START, to: "build", on: "passed" },
        { from: "build", to: "tests", on: "passed" },
        { from: "tests", to: "docs", on: "passed" },
        { from: "docs", to: END, on: "passed" },
        { from: "tests", to: "build", on: "failed" },
      ],
    },
  };

  it("leads from stage to stage as its edges say, not as the list does", () => {
    const { state, commands, ignored } = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build") },
      { type: "run.succeeded", ...ref(1, "tests") },
    ]);
    expect(ignored).toEqual([]);
    expect(commands.filter(({ type }) => type === "start-run")).toEqual([
      { type: "start-run", ...ref(1, "build"), feedback: [] },
      { type: "start-run", ...ref(1, "tests"), feedback: [] },
      { type: "start-run", ...ref(1, "docs"), feedback: [] },
    ]);
    expect(state).toMatchObject({ stage: "docs", phase: "running" });
  });

  it("sends failed work back where its edge says", () => {
    const { state } = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build") },
      { type: "run.failed", ...ref(1, "tests"), reason: "1 failing" },
    ]);
    expect(state).toMatchObject({ stage: "build", phase: "running", attempt: 2, tested: 1 });
  });

  it("is done at its end, and blocks where it leads to a stage the pipeline lost", () => {
    const lost: FactoryConfig = {
      ...config,
      stages: config.stages.filter(({ name }) => name !== "tests"),
    };
    const { state } = run(lost, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build") },
    ]);
    expect(state).toMatchObject({
      stage: "build",
      phase: "blocked",
      reason: "the ticket's flow goes on to `tests`, which its pipeline no longer has",
    });
  });
});

describe("a merge stage", () => {
  const stages = (risk = "") =>
    factory(`${risk}stages:
  implement: { agent: developer, gate: review }
  merge: { kind: merge }
  announce: { kind: notify, to: releases, message: It is in main. }
  sign-off: { gate: manual }
`);
  const low = { level: "low" as const, reasons: [] };
  const toMerge = (config: FactoryConfig, approve = true) =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: low },
      ...(approve
        ? [
            {
              type: "gate.decided" as const,
              stage: "implement",
              decision: "approved" as const,
              feedback: [],
            },
          ]
        : []),
    ]);

  it("waits for a person to merge what a person approved, then goes on after the merge", () => {
    const config = stages();
    const waiting = toMerge(config);
    expect(waiting.state).toMatchObject({
      stage: "merge",
      phase: "merge",
      status: "waiting",
      reason: "waits to be merged at `merge`",
    });
    const merged = run(config, [{ type: "change.merged" }], waiting.state);
    expect(merged.commands).toEqual([
      { type: "notify", stage: "announce", to: ["releases"], message: "It is in main." },
      { type: "report", status: "waiting", stage: "sign-off" },
    ]);
    expect(merged.state).toMatchObject({ stage: "sign-off", phase: "manual", merged: true });
    // Merged once: the pull request being seen as merged again changes nothing.
    expect(run(config, [{ type: "change.merged" }], merged.state).ignored).toEqual([
      "change.merged: it is merged already",
    ]);
    const done = run(
      config,
      [{ type: "gate.decided", stage: "sign-off", decision: "approved", feedback: [] }],
      merged.state,
    );
    expect(done.state).toEqual({ status: "done", attempt: 0, tries: 0, rework: 0 });
  });

  it("merges by itself what passed without a person, where the project lets it", () => {
    const config = factory(`risk: { autoApprove: low, autoMerge: true }
stages:
  implement: { agent: developer, gate: auto }
  merge: { kind: merge }
  announce: { kind: notify, to: releases }
`);
    const merging = toMerge(config, false);
    expect(merging.state).toMatchObject({ stage: "merge", phase: "merging", status: "running" });
    const done = run(config, [{ type: "change.merged" }], merging.state);
    expect(done.commands).toEqual([
      { type: "notify", stage: "announce", to: ["releases"] },
      { type: "report", status: "done" },
    ]);
    expect(done.state.status).toBe("done");
    // A person approved: a person merges, also where nightmill could.
    const reviewed = factory(`risk: { autoApprove: low, autoMerge: true }
stages:
  implement: { agent: developer, gate: review }
  merge: { kind: merge }
`);
    const approved = run(reviewed, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: { level: "high", reasons: [] } },
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
    ]);
    expect(approved.state).toMatchObject({ stage: "merge", phase: "merge", status: "waiting" });
  });

  it("skips what comes before it once the pull request is merged early", () => {
    const config = stages();
    const atGate = toMerge(config, false).state;
    expect(atGate).toMatchObject({ stage: "implement", phase: "gate" });
    const merged = run(config, [{ type: "change.merged" }], atGate);
    expect(merged.state).toMatchObject({ stage: "sign-off", merged: true });
  });

  it("sends the work back when a review asks for changes while it waits", () => {
    const config = stages();
    const waiting = toMerge(config).state;
    const feedback = [{ author: "bob", body: "Rename it." }];
    const back = run(
      config,
      [{ type: "gate.decided", stage: "merge", decision: "rejected", feedback }],
      waiting,
    );
    expect(back.state).toMatchObject({ stage: "implement", phase: "running", rework: 1, feedback });
    expect(back.commands[0]).toEqual({ type: "start-run", ...ref(2), feedback });
    // Approving while it waits to be merged decides nothing: the merge is what is left.
    const approved = run(
      config,
      [{ type: "gate.decided", stage: "merge", decision: "approved", feedback: [] }],
      waiting,
    );
    expect(approved.ignored).toEqual(["gate.decided: the stage is not waiting for a decision"]);
  });

  it("lets the agent resolve conflicts, as often as it may, then asks a person", () => {
    const config = factory(`risk: { autoApprove: low, autoMerge: true }
stages:
  implement: { agent: developer, gate: auto, questions: true }
  merge: { kind: merge }
`);
    const merging = toMerge(config, false).state;
    const conflict = {
      type: "change.merge_failed" as const,
      reason: "it conflicts with main",
      conflict: { target: "main" },
    };
    const resolving = run(config, [conflict], merging);
    expect(resolving.state).toMatchObject({
      stage: "implement",
      phase: "running",
      target: "main",
      mergeConflicts: 1,
    });
    expect(resolving.commands[0]).toEqual({
      type: "start-run",
      ...ref(2),
      feedback: [conflictFeedback("main")],
      target: "main",
    });
    // Resolved and rated again, it is merged by itself once more; the count goes on.
    const again = run(
      config,
      [
        { type: "run.succeeded", ...ref(2) },
        { type: "change.published", ...ref(2), risk: low },
      ],
      resolving.state,
    ).state;
    expect(again).toMatchObject({ stage: "merge", phase: "merging", mergeConflicts: 1 });
    expect(again.target).toBeUndefined();
    const twice = run(
      config,
      [
        conflict,
        { type: "run.succeeded", ...ref(3) },
        { type: "change.published", ...ref(3), risk: low },
        conflict,
      ],
      again,
    );
    expect(twice.state).toMatchObject({
      stage: "merge",
      phase: "gate",
      reason: "it conflicts with main; 2 runs did not resolve the conflicts",
    });
    // Other reasons it cannot merge go to a person at once.
    const checks = run(config, [{ type: "change.merge_failed", reason: "checks failed" }], merging);
    expect(checks.state).toMatchObject({ phase: "gate", reason: "checks failed" });
    // Approved then, a person merges it.
    const approved = run(
      config,
      [{ type: "gate.decided", stage: "merge", decision: "approved", feedback: [] }],
      checks.state,
    );
    expect(approved.state).toMatchObject({
      stage: "merge",
      phase: "merge",
      status: "waiting",
      approved: true,
      reason: "waits to be merged at `merge`",
    });
  });

  it("goes on at once when there is nothing to merge", () => {
    const config = stages();
    const { state, commands } = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1), unchanged: true },
    ]);
    expect(commands).toContainEqual({
      type: "notify",
      stage: "announce",
      to: ["releases"],
      message: "It is in main.",
    });
    expect(state).toMatchObject({ stage: "sign-off", phase: "manual" });
  });
});

describe("risk and approval stages", () => {
  const level = (of: "low" | "medium" | "high") => ({ level: of, reasons: [] });
  const flow = (risk: string, approval = "{ kind: approval }") =>
    factory(`${risk}suites:
  unit: { command: pnpm test }
stages:
  implement: { agent: developer, gate: auto }
  rate: { kind: risk }
  approve: ${approval}
  tests: { suites: [unit], gate: auto }
`);
  const published = (config: FactoryConfig, rated?: "low" | "medium" | "high") =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), ...(rated && { risk: level(rated) }) },
    ]);

  it("lets changes of low enough risk pass the approval by themselves", () => {
    const config = flow("risk: { autoApprove: medium }\n");
    // The rules rated it as it was published; the approval acts on that.
    const low = published(config, "medium");
    expect(low.state).toMatchObject({ stage: "tests", phase: "running", risk: level("medium") });
    const high = published(config, "high").state;
    expect(high).toMatchObject({
      stage: "approve",
      phase: "gate",
      status: "waiting",
      reason: "this change is of high risk",
    });
    expect(published(config).state).toMatchObject({
      stage: "approve",
      reason: "the risk of this change is not known",
    });
    // What people approved, people merge.
    const approved = run(
      config,
      [{ type: "gate.decided", stage: "approve", decision: "approved", feedback: [] }],
      high,
    );
    expect(approved.state).toMatchObject({ stage: "tests", approved: true });
  });

  it("waits for people where the project or the stage wants them, whatever the risk", () => {
    expect(published(flow(""), "low").state).toMatchObject({
      stage: "approve",
      phase: "gate",
      reason: "waits for approval at `approve`",
    });
    const always = flow(
      "risk: { autoApprove: medium }\n",
      "{ kind: approval, autoApprove: false, approvers: [role:lead] }",
    );
    expect(published(always, "low").state).toMatchObject({ stage: "approve", phase: "gate" });
    expect(always.stages[2]).toMatchObject({
      kind: "approval",
      gate: { mode: "review", approvers: ["role:lead"] },
    });
  });

  it("waits for as many different people as it needs, none who changed it by hand", () => {
    const config = flow("risk: { autoApprove: medium }\n", "{ kind: approval, approvals: 2 }");
    expect(config.stages[2]).toMatchObject({ kind: "approval", approvals: 2 });
    // Four eyes never pass by themselves, however low the risk.
    const waiting = published(config, "low").state;
    expect(waiting).toMatchObject({
      stage: "approve",
      phase: "gate",
      reason: "waits for approval of 2 people at `approve`",
    });
    const approve = (by?: string) => ({
      type: "gate.decided" as const,
      stage: "approve",
      decision: "approved" as const,
      feedback: [],
      ...(by !== undefined && { by }),
    });
    const one = run(config, [approve("lee")], { ...waiting, authors: ["ada"] });
    expect(one.state).toMatchObject({
      stage: "approve",
      phase: "gate",
      approvedBy: ["lee"],
      reason: "1 of 2 approvals at `approve`: waits for another person",
    });
    expect(run(config, [approve("lee")], one.state).ignored).toEqual([
      "gate.decided: you approved it already: another person approves it",
    ]);
    expect(run(config, [approve("ada")], one.state).ignored).toEqual([
      "gate.decided: you worked on this change by hand: another person approves it",
    ]);
    expect(run(config, [approve()], one.state).ignored).toEqual([
      "gate.decided: who approves has to be known here",
    ]);
    const two = run(config, [approve("kim")], one.state).state;
    expect(two).toMatchObject({ stage: "tests", approved: true, authors: ["ada"] });
    expect(two.approvedBy).toBeUndefined();
    // A request for changes starts the count again.
    const back = run(
      config,
      [{ type: "gate.decided", stage: "approve", decision: "rejected", feedback: [] }],
      one.state,
    ).state;
    expect(back).toMatchObject({ stage: "implement", phase: "running" });
    expect(back.approvedBy).toBeUndefined();
  });

  it("sends the work back to the agent when people ask for changes", () => {
    const config = flow("");
    const waiting = published(config, "low").state;
    const feedback = [{ author: "lee", body: "Check the input." }];
    const back = run(
      config,
      [{ type: "gate.decided", stage: "approve", decision: "rejected", feedback }],
      waiting,
    );
    expect(back.state).toMatchObject({ stage: "implement", phase: "running", rework: 1, feedback });
    // Reworked, it is rated anew.
    expect(back.state.risk).toBeUndefined();
  });

  it("asks the agent at the risk stage, where the project wants an agent to rate", () => {
    const config = flow("risk: { autoApprove: low, assess: agent }\n");
    const assessing = published(config, "low");
    // Not after the agent stage: the risk stage rates.
    expect(assessing.state).toMatchObject({ stage: "rate", phase: "assessing", attempt: 1 });
    expect(assessing.commands).toContainEqual({
      type: "start-run",
      stage: "rate.risk",
      attempt: 1,
      feedback: [],
    });
    const rated = (risk: "low" | "medium") =>
      run(
        config,
        [{ type: "run.succeeded", ...ref(1, "rate.risk"), risk: level(risk) }],
        assessing.state,
      ).state;
    expect(rated("low")).toMatchObject({ stage: "tests", risk: level("low") });
    expect(rated("medium")).toMatchObject({
      stage: "approve",
      reason: "this change is of medium risk",
    });
    const failed = run(
      config,
      [{ type: "run.failed", ...ref(1, "rate.risk"), reason: "no answer" }],
      assessing.state,
    ).state;
    expect(failed).toMatchObject({
      stage: "rate",
      phase: "gate",
      reason: "no agent has rated the risk: no answer",
    });
  });

  it("keeps ratings to flows that act on them", () => {
    const config = factory(`risk: {}
suites:
  unit: { command: pnpm test }
stages:
  implement: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
`);
    expect(published(config, "low").state).toMatchObject({ stage: "tests" });
    expect(published(config, "low").state.risk).toBeUndefined();
  });
});

describe("an approval before the work", () => {
  it("leaves the auto gate of later work to its risk, as without approval stages", () => {
    const config = factory(`risk: { autoApprove: low, autoMerge: true }
stages:
  sign-off: { kind: approval }
  implement: { agent: developer, gate: auto }
`);
    const waiting = run(config, [{ type: "ticket.imported" }]).state;
    expect(waiting).toMatchObject({ stage: "sign-off", phase: "gate" });
    const high = run(
      config,
      [
        { type: "gate.decided", stage: "sign-off", decision: "approved", feedback: [] },
        { type: "run.succeeded", ...ref(1) },
        { type: "change.published", ...ref(1), risk: { level: "high", reasons: [] } },
      ],
      waiting,
    ).state;
    expect(high).toMatchObject({
      stage: "implement",
      phase: "gate",
      reason: "this change is of high risk",
    });
  });
});

describe("a risk stage without an approval after it", () => {
  it("merges by itself only what is rated low enough", () => {
    const config = factory(`risk: { autoApprove: low, autoMerge: true, assess: agent }
stages:
  implement: { agent: developer, gate: auto }
  rate: { kind: risk }
  ship: { kind: merge }
`);
    const assessing = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: { level: "low", reasons: [] } },
    ]).state;
    expect(assessing).toMatchObject({ stage: "rate", phase: "assessing" });
    const rated = (level: "low" | "medium") =>
      run(
        config,
        [{ type: "run.succeeded", ...ref(1, "rate.risk"), risk: { level, reasons: [] } }],
        assessing,
      ).state;
    expect(rated("low")).toMatchObject({ stage: "ship", phase: "merging" });
    expect(rated("medium")).toMatchObject({
      stage: "ship",
      phase: "gate",
      reason: "this change is of medium risk",
    });
    // The rules alone rated it too high: the auto gate asks, as it does without these stages.
    const high = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), risk: { level: "high", reasons: [] } },
    ]).state;
    expect(high).toMatchObject({ stage: "implement", phase: "gate" });
  });
});

describe("a review stage", () => {
  const config = factory(`stages:
  implement: { agent: developer, gate: auto }
  look: { kind: review, rounds: 1 }
  sign-off: { gate: manual }
`);
  const reviewing = run(config, [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
  ]);
  const verdict = (approved: boolean, from = reviewing.state, attempt = 1) =>
    run(
      config,
      [
        {
          type: "run.succeeded",
          ...ref(attempt, "look.review"),
          review: { approved, feedback: approved ? [] : [{ author: "bot", body: "Add a test." }] },
        },
      ],
      from,
    );

  it("has an agent look at what was published, and goes on once it approves", () => {
    expect(reviewing.state).toMatchObject({ stage: "look", phase: "reviewing", attempt: 1 });
    expect(reviewing.commands).toContainEqual({
      type: "start-run",
      stage: "look.review",
      attempt: 1,
      feedback: [],
    });
    expect(verdict(true).state).toMatchObject({ stage: "sign-off", phase: "manual" });
  });

  it("sends the work back with the comments, as often as it may, then asks a person", () => {
    const back = verdict(false);
    expect(back.state).toMatchObject({
      stage: "implement",
      phase: "running",
      attempt: 2,
      feedback: [{ author: "bot", body: "Add a test." }],
      sentBack: { look: 1 },
    });
    const again = run(
      config,
      [
        { type: "run.succeeded", ...ref(2) },
        { type: "change.published", ...ref(2) },
      ],
      back.state,
    ).state;
    expect(again).toMatchObject({ stage: "look", phase: "reviewing", attempt: 2 });
    const asks = verdict(false, again, 2).state;
    expect(asks).toMatchObject({
      stage: "look",
      phase: "gate",
      reason: "the agent review at `look` still asks for changes",
    });
    // The person decides: on, or back once more.
    const decide = (decision: "approved" | "rejected") =>
      run(config, [{ type: "gate.decided", stage: "look", decision, feedback: [] }], asks).state;
    expect(decide("approved")).toMatchObject({ stage: "sign-off" });
    expect(decide("rejected")).toMatchObject({ stage: "implement", phase: "running", rework: 1 });
  });

  it("asks a person when the agent gives no verdict, and skips when nothing was published", () => {
    const failed = run(
      config,
      [{ type: "run.failed", ...ref(1, "look.review"), reason: "timeout" }],
      reviewing.state,
    ).state;
    expect(failed).toMatchObject({ stage: "look", phase: "gate" });
    const unchanged = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1), unchanged: true },
    ]).state;
    expect(unchanged).toMatchObject({ stage: "sign-off" });
  });
});

describe("stages after a merge that change files", () => {
  const config = factory(`stages:
  implement: { agent: developer, gate: auto }
  merge: { kind: merge }
  changelog: { agent: developer, gate: review }
  again: { kind: merge }
  tell: { kind: notify, to: releases }
`);
  const merged = run(config, [
    { type: "ticket.imported" },
    { type: "run.succeeded", ...ref(1) },
    { type: "change.published", ...ref(1) },
    { type: "change.merged" },
  ]).state;

  it("publish a follow-up, which the next merge stage merges", () => {
    expect(merged).toMatchObject({ stage: "changelog", phase: "running", merged: true });
    const atGate = run(
      config,
      [
        { type: "run.succeeded", ...ref(1, "changelog") },
        { type: "change.published", ...ref(1, "changelog") },
      ],
      merged,
    ).state;
    // A new pull request: not merged yet.
    expect(atGate).toMatchObject({ stage: "changelog", phase: "gate" });
    expect(atGate.merged).toBeUndefined();
    const waiting = run(
      config,
      [{ type: "gate.decided", stage: "changelog", decision: "approved", feedback: [] }],
      atGate,
    ).state;
    expect(waiting).toMatchObject({ stage: "again", phase: "merge", status: "waiting" });
    const done = run(config, [{ type: "change.merged" }], waiting);
    expect(done.commands).toContainEqual({ type: "notify", stage: "tell", to: ["releases"] });
    expect(done.state.status).toBe("done");
    // Merged early, the follow-up goes on after its own merge stage.
    const early = run(config, [{ type: "change.merged" }], atGate).state;
    expect(early.status).toBe("done");
  });

  it("go on past the next merge stage when they change nothing", () => {
    const unchanged = run(
      config,
      [{ type: "run.succeeded", ...ref(1, "changelog"), unchanged: true }],
      merged,
    );
    expect(unchanged.state.status).toBe("done");
  });
});

describe("a stage's `when`", () => {
  const config = factory(`stages:
  implement: { agent: developer, gate: auto }
  payments: { kind: review, when: { paths: ["payments/**"], any: [{ labels: [pci] }, { risk: { atLeast: medium } }] } }
  sign-off: { gate: manual }
`);
  const publish = (
    event: Partial<Extract<TicketEvent, { type: "change.published" }>>,
    labels?: string[],
  ) =>
    run(config, [
      { type: "ticket.imported", ...(labels && { labels }) },
      { type: "run.succeeded", ...ref(1) },
      { type: "change.published", ...ref(1), ...event },
    ]).state;
  const medium = { level: "medium" as const, reasons: [] };

  it("runs the stage where its condition holds", () => {
    expect(publish({ paths: ["payments/card.ts"] }, ["PCI"])).toMatchObject({
      stage: "payments",
      phase: "reviewing",
      labels: ["PCI"],
      paths: ["payments/card.ts"],
    });
    expect(publish({ paths: ["payments/card.ts"], risk: medium })).toMatchObject({
      stage: "payments",
    });
  });

  it("skips it, with why, where it does not", () => {
    const skipped = publish({ paths: ["README.md"] }, ["pci"]);
    expect(skipped).toMatchObject({
      stage: "sign-off",
      phase: "manual",
      skipped: { payments: "its `when` does not hold" },
    });
    // Labels the tracker has now count.
    expect(
      publish(
        { paths: ["payments/card.ts"], labels: ["docs"], risk: { level: "low", reasons: [] } },
        ["pci"],
      ),
    ).toMatchObject({
      stage: "sign-off",
    });
  });

  it("runs it where a fact is not known, such as the files of a large change", () => {
    expect(publish({ manyPaths: true }, ["pci"])).toMatchObject({
      stage: "payments",
      manyPaths: true,
    });
    const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `file-${i}.ts`);
    expect(publish({ paths: many }, ["pci"])).toMatchObject({ stage: "payments", manyPaths: true });
    // The risk is not known: the stage runs, as the other part of `any` does not decide.
    expect(publish({ paths: ["payments/card.ts"] })).toMatchObject({ stage: "payments" });
  });
});

describe("a stage's onFail", () => {
  it("sends failed tests back as often as it says, within the instance's limit", () => {
    const config = factory(`suites: { unit: { command: "true" } }
stages:
  spec: { agent: developer, gate: auto }
  build: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto, onFail: { sendBackTo: spec, rounds: 1 } }
`);
    const atTests = run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "spec") },
      { type: "change.published", ...ref(1, "spec") },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build") },
    ]).state;
    expect(atTests).toMatchObject({ stage: "tests", phase: "running" });
    const back = run(
      config,
      [{ type: "run.failed", ...ref(1, "tests"), reason: "2 failed" }],
      atTests,
    ).state;
    expect(back).toMatchObject({ stage: "spec", phase: "running", tested: 1 });
    const again = run(
      config,
      [
        { type: "run.succeeded", ...ref(2, "spec") },
        { type: "change.published", ...ref(2, "spec") },
        { type: "run.succeeded", ...ref(2, "build") },
        { type: "change.published", ...ref(2, "build") },
        { type: "run.failed", ...ref(2, "tests"), reason: "2 failed" },
      ],
      back,
    ).state;
    expect(again).toMatchObject({
      stage: "tests",
      phase: "blocked",
      reason: "the tests failed after 1 rounds of fixing: 2 failed",
    });
  });
});

describe("a flow with edges", () => {
  const config = factory(`stages:
  build: { agent: developer, gate: auto }
  api-docs: { agent: writer, gate: auto }
  sign-off: { gate: manual }
edges:
  - { from: build, to: api-docs, when: { paths: ["api/**"] } }
  - build -> sign-off
`);
  const built = (paths: string[]) =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build"), paths },
    ]).state;

  it("takes the way whose condition holds for what the ticket changed", () => {
    expect(built(["api/orders.ts"])).toMatchObject({ stage: "api-docs", phase: "running" });
    expect(built(["web/page.tsx"])).toMatchObject({
      stage: "sign-off",
      skipped: { "api-docs": "the ticket's way leads past it" },
    });
  });
});

describe("stages side by side", () => {
  const pipeline = (join = "") =>
    factory(`suites: { unit: { command: "true" } }
stages:
  build: { agent: developer, gate: auto }
  tests: { suites: [unit] }
  security: { agent: developer, uses: security-review }
  sign-off: { gate: manual }
edges:
  - build -> [tests, security]
  - ${join === "" ? `"[tests, security] -> sign-off"` : `{ from: [tests, security], to: sign-off, join: ${join} }`}
`);
  const entered = (config: FactoryConfig) =>
    run(config, [
      { type: "ticket.imported" },
      { type: "run.succeeded", ...ref(1, "build") },
      { type: "change.published", ...ref(1, "build") },
    ]);
  const approved = { approved: true, feedback: [] };

  it("start together, and the flow goes on once all of them passed", () => {
    const config = pipeline();
    const { state, commands } = entered(config);
    expect(state).toMatchObject({
      stage: "tests",
      phase: "running",
      alongside: { tests: { attempt: 1 }, security: { attempt: 1 } },
    });
    expect(commands.filter(({ type }) => type === "start-run").slice(-2)).toMatchObject([
      { stage: "tests", attempt: 1 },
      { stage: "security", attempt: 1 },
    ]);
    const half = run(config, [{ type: "run.succeeded", ...ref(1, "tests") }], state).state;
    expect(half).toMatchObject({ stage: "tests", alongside: { tests: { passed: true } } });
    const through = run(
      config,
      [{ type: "run.succeeded", ...ref(1, "security"), review: approved }],
      half,
    ).state;
    expect(through).toMatchObject({ stage: "sign-off", phase: "manual" });
    expect(through.alongside).toBeUndefined();
    expect(through.attempts).toMatchObject({ tests: 1, security: 1 });
  });

  it("send the work back when one fails, and stop the others", () => {
    const config = pipeline();
    const { state } = entered(config);
    const back = run(
      config,
      [{ type: "run.failed", ...ref(1, "tests"), reason: "1 failed" }],
      state,
    );
    expect(back.state).toMatchObject({ stage: "build", phase: "running", tested: 1 });
    expect(back.commands).toContainEqual({ type: "cancel-run", stage: "security", attempt: 1 });
    // Their runs keep counting when the group runs again.
    const again = run(
      config,
      [
        { type: "run.succeeded", ...ref(2, "build") },
        { type: "change.published", ...ref(2, "build") },
      ],
      back.state,
    ).state;
    expect(again.alongside).toEqual({ tests: { attempt: 2 }, security: { attempt: 2 } });
  });

  it("with join: any, go on once one passed", () => {
    const config = pipeline("any");
    const { state } = entered(config);
    const failed = run(
      config,
      [{ type: "run.succeeded", ...ref(1, "security"), review: { approved: false, feedback: [] } }],
      state,
    ).state;
    expect(failed).toMatchObject({ stage: "tests", alongside: { security: { failed: true } } });
    const through = run(config, [{ type: "run.succeeded", ...ref(1, "tests") }], failed);
    expect(through.state).toMatchObject({ stage: "sign-off" });
  });

  it("start a run that could not start again once another is through", () => {
    const config = pipeline();
    const { state } = entered(config);
    const held = run(
      config,
      [{ type: "run.held", ...ref(1, "security"), reason: "no slot" }],
      state,
    );
    // The tests still run: it waits for them, and nothing stops.
    expect(held.state).toMatchObject({ phase: "running", alongside: { security: { held: true } } });
    expect(held.commands.filter(({ type }) => type === "cancel-run")).toEqual([]);
    const next = run(config, [{ type: "run.succeeded", ...ref(1, "tests") }], held.state);
    expect(next.state.alongside).toEqual({
      tests: { attempt: 1, passed: true },
      security: { attempt: 2 },
    });
    expect(next.commands.at(-1)).toMatchObject({
      type: "start-run",
      stage: "security",
      attempt: 2,
    });
  });

  it("wait once nothing runs, and a retry starts only what has not passed", () => {
    const config = pipeline();
    const { state } = entered(config);
    const blockedState = run(
      config,
      [
        { type: "run.succeeded", ...ref(1, "tests") },
        { type: "run.held", ...ref(1, "security"), reason: "no slot" },
      ],
      state,
    ).state;
    expect(blockedState).toMatchObject({
      phase: "blocked",
      held: true,
      group: "@[security,tests]",
      alongside: { tests: { attempt: 1, passed: true } },
    });
    const retried = run(config, [{ type: "ticket.retried" }], blockedState);
    expect(retried.state.alongside).toEqual({
      tests: { attempt: 1, passed: true },
      security: { attempt: 2 },
    });
    expect(retried.commands.filter(({ type }) => type === "start-run")).toMatchObject([
      { stage: "security", attempt: 2 },
    ]);
    const through = run(
      config,
      [{ type: "run.succeeded", ...ref(2, "security"), review: approved }],
      retried.state,
    ).state;
    expect(through).toMatchObject({ stage: "sign-off" });
  });

  it("stop together when the ticket is cancelled", () => {
    const config = pipeline();
    const { state } = entered(config);
    const cancelled = run(config, [{ type: "ticket.cancelled" }], state);
    expect(cancelled.commands).toEqual(
      expect.arrayContaining([
        { type: "cancel-run", stage: "tests", attempt: 1 },
        { type: "cancel-run", stage: "security", attempt: 1 },
      ]),
    );
  });
});
