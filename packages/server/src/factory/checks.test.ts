import type { Finding } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { checkComment, checkVerdict, findingCounts } from "./checks.js";

const finding = (severity: Finding["severity"], title: string): Finding => ({
  type: "finding",
  severity,
  title,
});

describe("a check's verdict", () => {
  it("fails on findings as bad as the threshold, and gives the worst first", () => {
    const findings = [finding("low", "style"), finding("critical", "key"), finding("medium", "x")];
    const verdict = checkVerdict({ name: "scan", failOn: "medium" }, findings);
    expect(verdict.approved).toBe(false);
    expect(verdict.feedback.map(({ body }) => body)).toEqual([
      "critical: key",
      "medium: x",
      "low: style",
    ]);
    expect(checkVerdict({ name: "scan", failOn: "critical" }, findings.slice(0, 1)).approved).toBe(
      true,
    );
    expect(findingCounts(findings)).toBe("1 critical, 1 medium, 1 low");
  });

  it("says on the pull request what it found, and where the rest is", () => {
    const many = Array.from({ length: 23 }, (_, index) => finding("high", `key ${index}`));
    const verdict = checkVerdict({ name: "scan", failOn: "high" }, many);
    expect(verdict.feedback).toHaveLength(20);
    const comment = checkComment("abcdef1234", { name: "scan", failOn: "high" }, many, verdict);
    expect(comment.split("\n")[0]).toBe(
      "The check `scan` looked at `abcdef12` and found 23 high, so the work goes back.",
    );
    expect(comment).toContain("And 3 more, in the run's log.");
    const clean = checkVerdict({ name: "scan", failOn: "high" }, []);
    expect(checkComment("abcdef1234", { name: "scan", failOn: "high" }, [], clean)).toBe(
      "The check `scan` looked at `abcdef12` and found nothing.",
    );
  });
});
