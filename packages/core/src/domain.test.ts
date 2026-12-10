import { describe, expect, it } from "vitest";
import {
  ACTOR_TYPES,
  ARTIFACT_STORAGES,
  GATE_DECISIONS,
  GATE_MODES,
  isActorType,
  isArtifactStorage,
  isGateDecision,
  isGateMode,
  isRunStatus,
  isTicketStatus,
  RUN_STATUSES,
  TICKET_STATUSES,
} from "./domain.js";

const guards = [
  ["GATE_MODES", GATE_MODES, isGateMode],
  ["GATE_DECISIONS", GATE_DECISIONS, isGateDecision],
  ["TICKET_STATUSES", TICKET_STATUSES, isTicketStatus],
  ["RUN_STATUSES", RUN_STATUSES, isRunStatus],
  ["ACTOR_TYPES", ACTOR_TYPES, isActorType],
  ["ARTIFACT_STORAGES", ARTIFACT_STORAGES, isArtifactStorage],
] as const;

describe.each(guards)("%s", (_name, values, guard) => {
  it("accepts every listed value", () => {
    for (const value of values) expect(guard(value)).toBe(true);
  });

  it("rejects unknown values and non-strings", () => {
    for (const value of ["", "unknown", values[0].toUpperCase(), 1, null, undefined, {}]) {
      expect(guard(value)).toBe(false);
    }
  });

  it("has no duplicates", () => {
    expect(new Set(values).size).toBe(values.length);
  });
});

it("the gate modes are auto, review and manual", () => {
  expect(GATE_MODES).toEqual(["auto", "review", "manual"]);
});
