import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { checkContractSchemas, checkInvocation, fails, parseCheckLine } from "./check.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const invocation = () =>
  checkInvocation({
    image: `ghcr.io/acme/scanner@sha256:${"a".repeat(64)}`,
    command: ["nightmill-check", "--quiet"],
    home: "/home/nightmill",
    settings: { rules: "strict" },
    task: { runId: "r1", stage: "secrets", workspace: "/workspace", base: "abc", failOn: "high" },
  });

describe("the check contract", () => {
  it("gives the image its task in a file, as agents get theirs", () => {
    const run = invocation();
    expect(run.command).toEqual(["nightmill-check", "--quiet"]);
    expect(run.env).toEqual({ NIGHTMILL_TASK: "/home/nightmill/.nightmill/task.json" });
    expect(run.egress).toEqual([]);
    expect(JSON.parse(run.files[0]?.content ?? "")).toEqual({
      contract: 1,
      kind: "check",
      home: "/home/nightmill",
      settings: { rules: "strict" },
      task: { runId: "r1", stage: "secrets", workspace: "/workspace", base: "abc", failOn: "high" },
    });
  });

  it("reads findings and the result, and leaves other lines to the log", () => {
    expect(
      parseCheckLine(
        '{"type":"finding","severity":"high","title":"An AWS key","path":"src/a.ts","line":3,"rule":"aws"}',
      ),
    ).toEqual({
      type: "finding",
      severity: "high",
      title: "An AWS key",
      path: "src/a.ts",
      line: 3,
      rule: "aws",
    });
    expect(parseCheckLine('{"type":"result","outcome":"succeeded","summary":"1 finding"}')).toEqual(
      { type: "result", outcome: "succeeded", summary: "1 finding" },
    );
    expect(parseCheckLine('{"type":"finding","severity":"dire","title":"x"}')).toBeUndefined();
    expect(parseCheckLine("scanning 12 files")).toBeUndefined();
    expect(parseCheckLine("{not json")).toBeUndefined();
  });

  it("fails on findings as bad as the threshold, or worse", () => {
    expect(fails("critical", "high")).toBe(true);
    expect(fails("high", "high")).toBe(true);
    expect(fails("medium", "high")).toBe(false);
    expect(fails("info", "low")).toBe(false);
  });
});

describe("the check contract's JSON Schemas", () => {
  const { task, event } = checkContractSchemas();

  it("are committed under schemas/ (run `pnpm schema:update` after changes)", async () => {
    await expect(`${JSON.stringify(task, null, 2)}\n`).toMatchFileSnapshot(
      path.join(repoRoot, "schemas/check-task.schema.json"),
    );
    await expect(`${JSON.stringify(event, null, 2)}\n`).toMatchFileSnapshot(
      path.join(repoRoot, "schemas/check-event.schema.json"),
    );
  });

  it("accept what nightmill writes and reads", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const file = JSON.parse(invocation().files[0]?.content ?? "");
    expect(ajv.validate(task, file), JSON.stringify(ajv.errors)).toBe(true);
    expect(ajv.validate(event, { type: "finding", severity: "low", title: "x" })).toBe(true);
    expect(ajv.validate(event, { type: "finding", severity: "low", title: "x", more: 1 })).toBe(
      false,
    );
  });
});
