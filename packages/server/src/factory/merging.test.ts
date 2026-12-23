import { DEFAULT_RISK } from "@nightmill/core";
import type { CheckResults, MergeOutcome, ScmHost } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { mergeApproved } from "./merging.js";

const MINUTE = 60_000;
const change = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };
const rules = { ...DEFAULT_RISK, autoMerge: true };

describe("mergeApproved", () => {
  const merge = async (
    options: {
      state?: string;
      headSha?: string;
      checks?: CheckResults["state"];
      outcome?: MergeOutcome;
      rules?: typeof rules;
      minutes?: number;
      conflict?: boolean;
    } = {},
  ) => {
    let merged = false;
    const scm = {
      getChangeRequest: async () => ({
        state: options.state ?? "open",
        headSha: options.headSha ?? change.sha,
      }),
      checks: async () => ({ state: options.checks ?? "passed", failures: [] }),
      mergeChangeRequest: async () => {
        merged = true;
        return options.outcome ?? { merged: true };
      },
    } as unknown as ScmHost;
    const elapsed = (options.minutes ?? 0) * MINUTE;
    const repo = { host: "example.com", path: "a/b" };
    const conflicts = async () => (options.conflict ? { target: "main" } : undefined);
    const result = await mergeApproved(
      scm,
      repo,
      change,
      options.rules ?? rules,
      elapsed,
      conflicts,
    );
    return { ...result, merged };
  };

  it("merges what is still as it was rated, once its checks have passed", async () => {
    expect(await merge()).toEqual({ state: "merged", merged: true });
    expect(await merge({ state: "closed" })).toEqual({ state: "closed", merged: false });
    expect(await merge({ state: "merged" })).toEqual({ state: "merged", merged: false });
    for (const refused of [
      { headSha: "b".repeat(40) },
      { checks: "failed" as const },
      { rules: DEFAULT_RISK },
    ]) {
      expect(await merge(refused)).toMatchObject({ state: "refused", merged: false });
    }
  });

  it("waits for checks, but not forever", async () => {
    expect(await merge({ checks: "pending" })).toMatchObject({ state: "waiting", merged: false });
    expect(await merge({ checks: "pending", minutes: 181 })).toMatchObject({ state: "refused" });
  });

  it("merges without any checks only if the project wants that", async () => {
    const without = { ...rules, requireChecks: false };
    expect(await merge({ checks: "none", rules: without })).toMatchObject({ state: "waiting" });
    expect(await merge({ checks: "none", rules: without, minutes: 4 })).toMatchObject({
      state: "merged",
    });
    expect(await merge({ checks: "none", minutes: 4 })).toMatchObject({
      state: "refused",
      merged: false,
    });
  });

  it("tries again only if the host says that it may help", async () => {
    const outcome = (retry: boolean) => ({ merged: false as const, reason: "No.", retry });
    expect(await merge({ outcome: outcome(true) })).toMatchObject({ state: "waiting" });
    expect(await merge({ outcome: outcome(false) })).toMatchObject({
      state: "refused",
      reason: "not merged: No.",
    });
  });

  it("says when the host refused for conflicts with the target branch", async () => {
    const outcome = { merged: false as const, reason: "Not mergeable.", retry: false };
    expect(await merge({ outcome, conflict: true })).toMatchObject({
      state: "conflict",
      target: "main",
      reason: "not merged: Not mergeable.",
    });
  });

  describe("with pull requests in other repositories", () => {
    const repo = { host: "example.com", path: "a/b" };
    const host = (
      state: string,
      headSha: string,
      log: string[],
      name: string,
      outcome: MergeOutcome = { merged: true },
      checks: CheckResults["state"] = "passed",
    ) =>
      ({
        getChangeRequest: async () => ({ state, headSha }),
        checks: async () => ({ state: checks, failures: [] }),
        mergeChangeRequest: async () => {
          log.push(name);
          return outcome;
        },
      }) as unknown as ScmHost;
    const other = (name: string, scm: ScmHost) => ({
      scm,
      repo: { host: "example.com", path: `a/${name}` },
      change: { name, id: "1", url: `https://example.com/${name}/pull/1`, sha: "c".repeat(40) },
    });
    const none = async () => undefined;

    it("merges the others first, and skips one merged already", async () => {
      const log: string[] = [];
      const result = await mergeApproved(
        host("open", change.sha, log, "main"),
        repo,
        change,
        rules,
        0,
        none,
        [
          other("lib", host("open", "c".repeat(40), log, "lib")),
          other("done", host("merged", "c".repeat(40), log, "done")),
        ],
      );
      expect(result).toEqual({ state: "merged" });
      expect(log).toEqual(["lib", "main"]);
    });

    it("merges none while one is not ready", async () => {
      const log: string[] = [];
      const main = host("open", change.sha, log, "main");
      const cases: [ScmHost, unknown][] = [
        [
          host("closed", "c".repeat(40), log, "lib"),
          { reason: "not merged: the pull request in `lib` was closed" },
        ],
        [
          host("open", "d".repeat(40), log, "lib"),
          { reason: "not merged: there are new commits in `lib` that nightmill has not rated" },
        ],
        [
          host("open", "c".repeat(40), log, "lib", { merged: true }, "pending"),
          { state: "waiting", for: "its checks in `lib`" },
        ],
      ];
      for (const [scm, expected] of cases) {
        expect(
          await mergeApproved(main, repo, change, rules, 0, none, [other("lib", scm)]),
        ).toMatchObject(expected as object);
      }
      expect(log).toEqual([]);
    });

    it("says which are merged already when the last one cannot be", async () => {
      const log: string[] = [];
      const result = await mergeApproved(
        host("open", change.sha, log, "main", {
          merged: false,
          reason: "a review is required",
          retry: false,
        }),
        repo,
        change,
        rules,
        0,
        none,
        [other("lib", host("open", "c".repeat(40), log, "lib"))],
      );
      expect(result).toEqual({
        state: "refused",
        reason: "not merged: a review is required (the pull requests in `lib` are merged already)",
      });
    });

    it("merges none while one conflicts, and says where", async () => {
      const log: string[] = [];
      const lib = other("lib", host("open", "c".repeat(40), log, "lib"));
      const result = await mergeApproved(
        host("open", change.sha, log, "main"),
        repo,
        change,
        rules,
        0,
        async (where) => (where === lib ? { target: "main" } : undefined),
        [lib],
      );
      expect(result).toEqual({
        state: "conflict",
        reason: "not merged: the pull request in `lib` conflicts with `main`",
        target: "main",
        repository: "lib",
      });
      const own = await mergeApproved(
        host("open", change.sha, log, "main"),
        repo,
        change,
        rules,
        0,
        async (where) => (where === undefined ? { target: "main" } : undefined),
        [lib],
      );
      expect(own).toEqual({
        state: "conflict",
        reason: "not merged: it conflicts with `main`",
        target: "main",
      });
      expect(log).toEqual([]);
    });
  });
});
