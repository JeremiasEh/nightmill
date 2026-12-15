import type { PublishedChange, RiskRules } from "@nightmill/core";
import type { RepoRef, ScmHost } from "@nightmill/sdk";

const MINUTE = 60_000;
/** Checks do not appear at once after a push. */
const CHECKS_APPEAR_MS = 3 * MINUTE;
/** Then a human has to look why they do not end. */
const CHECKS_END_MS = 3 * 60 * MINUTE;

export type MergeResult =
  | { state: "merged" | "closed" }
  /** It may still be merged: look again later. */
  | { state: "waiting"; for: string }
  | { state: "refused"; reason: string }
  /** It conflicts with `target`, the branch it is to be merged into. */
  | { state: "conflict"; reason: string; target: string };

/** Merges a change nightmill approved by itself, if it is still what was approved and its checks passed. */
export async function mergeApproved(
  scm: ScmHost,
  repo: RepoRef,
  change: PublishedChange,
  rules: RiskRules | undefined,
  /** How long ago it was approved. */
  elapsedMs: number,
  /** Whether the change conflicts with its target branch, as the host says it has to be merged. */
  conflicts: () => Promise<{ target: string } | undefined>,
): Promise<MergeResult> {
  const refused = (reason: string): MergeResult => ({ state: "refused", reason });
  const { state, headSha } = await scm.getChangeRequest(repo, change.id);
  if (state !== "open") return { state };
  if (!rules?.autoMerge) return refused("the project does not merge by itself any more");
  if (headSha !== change.sha) {
    return refused("not merged: there are new commits that nightmill has not rated");
  }

  const checks = await scm.checks(repo, change.sha);
  if (checks.failures.length > 0) {
    const names = checks.failures.map(({ name }) => name).join(", ");
    return refused(`not merged: checks failed: ${names}`);
  }
  if (checks.state === "pending") {
    if (elapsedMs < CHECKS_END_MS) return { state: "waiting", for: "its checks" };
    return refused("not merged: its checks have not ended for three hours");
  }
  if (checks.state === "none") {
    if (elapsedMs < CHECKS_APPEAR_MS) return { state: "waiting", for: "its checks to appear" };
    if (rules.requireChecks) {
      return refused("not merged: it has no checks, and `risk.requireChecks` is not `false`");
    }
  } else if (checks.state !== "passed") {
    return refused("not merged: checks failed");
  }

  const result = await scm.mergeChangeRequest(repo, change.id, {
    sha: change.sha,
    method: rules.mergeMethod,
  });
  if (result.merged) return { state: "merged" };
  if (result.retry && elapsedMs < CHECKS_END_MS) return { state: "waiting", for: result.reason };
  // Hosts say it in their own words; git knows.
  const conflict = await conflicts();
  if (conflict !== undefined)
    return { state: "conflict", reason: `not merged: ${result.reason}`, ...conflict };
  return refused(`not merged: ${result.reason}`);
}
