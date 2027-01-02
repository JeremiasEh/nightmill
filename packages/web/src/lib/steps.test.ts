import type { RunView, TicketDetailView, TicketEventView } from "@nightmill/server/api";
import { describe, expect, it } from "vitest";
import { stepsOf } from "./steps.js";

const AT = "2026-01-02T12:00:00.000Z";
const PIPELINE: NonNullable<TicketDetailView["pipeline"]> = [
  { name: "story", kind: "agent", environments: [], gate: "requirements" },
  { name: "implement", kind: "agent", environments: [], gate: "code" },
  { name: "tests", kind: "tests", environments: [], gate: "verification" },
  { name: "deploy", kind: "deploy", environments: ["staging", "production"], gate: "deploy" },
];
const CHANGE = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };

let id = 0;
const run = (stage: string, status: RunView["status"] = "succeeded", cost = 1_000_000) =>
  ({ id: `r${++id}`, stage, status, costMicroUsd: cost }) as RunView;
const event = (
  stage: string | null,
  body: TicketEventView["event"],
  actor = { type: "system", name: "nightmill" },
): TicketEventView => ({ id: ++id, at: AT, actor, stage, event: body });
const ticket = (fields: Partial<TicketDetailView>) =>
  ({
    status: "running",
    stage: "story",
    phase: "running",
    environment: null,
    change: null,
    runs: [],
    history: [],
    pipeline: PIPELINE,
    ...fields,
  }) as TicketDetailView;
const brief = (fields: Partial<TicketDetailView>) =>
  stepsOf(ticket(fields)).map(({ name, state, status, details, environments }) => [
    name,
    state,
    status,
    details.join(" · "),
    environments.map(({ name, state }) => `${name}:${state}`).join(" "),
  ]);

describe("stepsOf", () => {
  it("shows stages side by side each with its own progress", () => {
    const pipeline: NonNullable<TicketDetailView["pipeline"]> = [
      { name: "implement", kind: "agent", environments: [], gate: "code" },
      { name: "tests", kind: "tests", environments: [], gate: "verification", alongside: "passed" },
      {
        name: "security",
        kind: "agent",
        environments: [],
        gate: "verification",
        alongside: "running",
      },
    ];
    expect(
      brief({
        stage: "tests",
        pipeline,
        runs: [run("implement"), run("tests", "succeeded", 0)],
      }).map(([name, state, status]) => [name, state, status]),
    ).toEqual([
      ["implement", "done", "Passed"],
      ["tests", "done", "Passed, waits for the others"],
      ["security", "working", "Running alongside"],
    ]);
  });

  it("shows what is done with its figures, what waits now, and what comes", () => {
    const jo = { type: "user", name: "Jo" };
    expect(
      brief({
        status: "waiting",
        stage: "deploy",
        phase: "gate",
        environment: "production",
        change: CHANGE,
        runs: [
          run("story"),
          run("implement", "failed"),
          run("implement"),
          run("implement.review", "succeeded", 500_000),
          run("tests", "succeeded", 0),
        ],
        history: [
          event(
            "story",
            { type: "gate.decided", stage: "story", decision: "approved", feedback: [] },
            jo,
          ),
          event(
            "implement",
            { type: "gate.decided", stage: "implement", decision: "rejected", feedback: [] },
            jo,
          ),
          event("implement", {
            type: "gate.decided",
            stage: "implement",
            decision: "approved",
            feedback: [],
          }),
        ],
      }),
    ).toEqual([
      ["story", "done", "Approved by Jo", "$1.00", ""],
      ["implement", "done", "Approved", "3 runs · 1 failed · sent back once · $2.50", ""],
      ["tests", "done", "Passed", "", ""],
      ["deploy", "waiting", "Waits for a review", "", "staging:done production:waiting"],
      ["Merge", "next", "After the last stage", "", ""],
    ]);
  });

  it("says a stuck stage, and leaves out the merge without a pull request", () => {
    expect(
      brief({ status: "waiting", stage: "implement", phase: "blocked", runs: [run("story")] }),
    ).toEqual([
      ["story", "done", "Passed", "$1.00", ""],
      ["implement", "failed", "Stuck: needs a person", "", ""],
      ["tests", "next", "Next", "", ""],
      ["deploy", "next", "Later", "", "staging:next production:next"],
    ]);
  });

  it("waits for a person to merge once every stage passed", () => {
    const steps = stepsOf(
      ticket({
        status: "waiting",
        stage: "deploy",
        phase: "merge",
        change: CHANGE,
        runs: PIPELINE.map(({ name }) => run(name)),
      }),
    );
    expect(steps.at(-2)?.status).toBe("Passed");
    expect(steps.at(-1)).toMatchObject({
      state: "waiting",
      status: "Ready: merge the pull request",
    });
  });

  it("marks stages skipped: with nothing to change, passed over, or after an early merge", () => {
    expect(
      brief({
        status: "done",
        stage: null,
        phase: null,
        change: CHANGE,
        runs: [run("story"), run("tests")],
        history: [
          event("story", { type: "run.succeeded", stage: "story", attempt: 1, unchanged: true }),
          event(null, { type: "change.merged" }),
        ],
      }),
    ).toEqual([
      ["story", "done", "Nothing to change", "$1.00", ""],
      ["implement", "skipped", "Skipped", "", ""],
      ["tests", "done", "Passed", "$1.00", ""],
      ["deploy", "skipped", "Merged before", "", "staging:skipped production:skipped"],
      ["Merge", "done", "Merged", "", ""],
    ]);
  });

  it("says where a cancelled ticket stopped, and what it never reached", () => {
    expect(
      brief({
        status: "cancelled",
        stage: "implement",
        phase: "gate",
        change: CHANGE,
        runs: [run("story"), run("implement")],
      }).map(([name, state, status]) => [name, state, status]),
    ).toEqual([
      ["story", "done", "Passed"],
      ["implement", "unreached", "Stopped here"],
      ["tests", "unreached", "Not reached"],
      ["deploy", "unreached", "Not reached"],
      ["Merge", "unreached", "Not merged"],
    ]);
  });
});

describe("stepsOf with a merge stage", () => {
  const pipeline: NonNullable<TicketDetailView["pipeline"]> = [
    { name: "implement", kind: "agent", environments: [], gate: "code" },
    { name: "ship", kind: "merge", environments: [], gate: "code" },
    { name: "announce", kind: "notify", environments: [], gate: "code" },
    { name: "sign-off", kind: "manual", environments: [], gate: "code" },
  ];

  it("shows the merge at its own stage, with nothing added after the last one", () => {
    const waiting = brief({
      pipeline,
      status: "waiting",
      stage: "ship",
      phase: "merge",
      change: CHANGE,
      runs: [run("implement")],
      history: [event("implement", { type: "run.succeeded", stage: "implement", attempt: 1 })],
    });
    expect(waiting.map(([name, state, status]) => [name, state, status])).toEqual([
      ["implement", "done", "Passed"],
      ["ship", "waiting", "Ready: merge the pull request"],
      ["announce", "next", "Next"],
      ["sign-off", "next", "Later"],
    ]);
  });

  it("shows it merged once the ticket went on after it", () => {
    const after = brief({
      pipeline,
      status: "waiting",
      stage: "sign-off",
      phase: "manual",
      change: CHANGE,
      runs: [run("implement")],
      history: [
        event("implement", { type: "run.succeeded", stage: "implement", attempt: 1 }),
        event("ship", { type: "change.merged" }),
      ],
    });
    expect(after.map(([name, state, status]) => [name, state, status])).toEqual([
      ["implement", "done", "Passed"],
      ["ship", "done", "Merged"],
      ["announce", "done", "Sent"],
      ["sign-off", "waiting", "Waits for a person to do it"],
    ]);
  });
});

describe("stepsOf with a condition", () => {
  it("says why a stage was left out", () => {
    const pipeline: NonNullable<TicketDetailView["pipeline"]> = [
      { name: "implement", kind: "agent", environments: [], gate: "code" },
      {
        name: "payments",
        kind: "review",
        environments: [],
        gate: "code",
        skipped: "its `when` does not hold",
      },
      { name: "sign-off", kind: "manual", environments: [], gate: "code" },
    ];
    const steps = brief({
      pipeline,
      status: "waiting",
      stage: "sign-off",
      phase: "manual",
      runs: [run("implement")],
      history: [event("implement", { type: "run.succeeded", stage: "implement", attempt: 1 })],
    });
    expect(steps[1]?.slice(0, 3)).toEqual([
      "payments",
      "skipped",
      "Skipped: its when does not hold",
    ]);
  });
});
