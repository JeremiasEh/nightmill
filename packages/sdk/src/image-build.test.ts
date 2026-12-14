import { describe, expect, it } from "vitest";
import { checkImageBuildSpec, type ImageBuildSpec } from "./image-build.js";

const spec: ImageBuildSpec = {
  buildId: "image-1",
  project: "shop",
  base: `sha256:${"a".repeat(64)}`,
  context: "file:runs/1/context.tar",
  contextId: "b".repeat(40),
  dockerfile: "Dockerfile",
  egress: ["registry.npmjs.org"],
  about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
  isolation: "gvisor",
  limits: { cpus: 1, memoryMb: 1024, pids: 100, timeoutSeconds: 60 },
};
const fields = (changes: Partial<ImageBuildSpec>) =>
  checkImageBuildSpec({ ...spec, ...changes }).map((problem) => problem.field);

describe("checkImageBuildSpec", () => {
  it("accepts a valid spec", () => {
    expect(fields({})).toEqual([]);
    expect(fields({ dockerfile: "docker/dev.Dockerfile" })).toEqual([]);
  });

  it("refuses what a run could not have either", () => {
    expect(fields({ buildId: "../x" })).toEqual(["buildId"]);
    expect(fields({ base: "node:latest" })).toEqual(["base"]);
    expect(fields({ isolation: "container-insecure" })).toEqual(["isolation"]);
    expect(fields({ egress: ["https://example.com"] })).toEqual(["egress[0]"]);
    expect(fields({ limits: { ...spec.limits, memoryMb: 0 } })).toEqual(["limits.memoryMb"]);
  });

  it("refuses paths out of the context and options in their place", () => {
    for (const dockerfile of ["../Dockerfile", "/etc/passwd", "a/../../b", "--squash", ""]) {
      expect(fields({ dockerfile })).toEqual(["dockerfile"]);
    }
    expect(fields({ project: "a b" })).toEqual(["project"]);
    expect(fields({ contextId: "main" })).toEqual(["contextId"]);
  });
});
