import { describe, expect, it } from "vitest";
import { stageLimits } from "./factory.js";

describe("a stage's limits", () => {
  const instance = { cpus: 2, memoryMb: 4096, pids: 512, timeoutSeconds: 3600 };

  it("make a run's timeout shorter, never longer", () => {
    expect(stageLimits(instance, undefined)).toBe(instance);
    expect(stageLimits(instance, { timeout: 10 })).toEqual({ ...instance, timeoutSeconds: 600 });
    expect(stageLimits(instance, { timeout: 120 })).toEqual(instance);
  });
});
