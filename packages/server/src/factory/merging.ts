import type { PublishedChange, RelatedChange, RiskRules } from "@nightmill/core";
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
  /**
   * It conflicts with `target`, the branch it is to be merged into; in the
   * project's other repository `repository`, if set.
   */
  | { state: "conflict"; reason: string; target: string; repository?: string };

/** A change request of the ticket in one of the project's other repositories, where it is. */
export interface RelatedTarget {
  scm: ScmHost;
  repo: RepoRef;
  change: RelatedChange;
}

const refused = (reason: string): MergeResult => ({ state: "refused", reason });

/** Whether the checks of a commit allow merging it; undefined if they do. */
async function checked(
  scm: ScmHost,
  repo: RepoRef,
  sha: string,
  rules: RiskRules,
  elapsedMs: number,
  /** Such as " in `lib`", for a change request of another repository. */
  where = "",
): Promise<MergeResult | undefined> {
  const checks = await scm.checks(repo, sha);
  if (checks.failures.length > 0) {
    const names = checks.failures.map(({ name }) => name).join(", ");
    return refused(`not merged: checks failed${where}: ${names}`);
  }
  if (checks.state === "pending") {
    if (elapsedMs < CHECKS_END_MS) return { state: "waiting", for: `its checks${where}` };
    return refused(`not merged: its checks${where} have not ended for three hours`);
  }
  if (checks.state === "none") {
    if (elapsedMs < CHECKS_APPEAR_MS) {
      return { state: "waiting", for: `its checks${where} to appear` };
    }
    if (rules.requireChecks) {
      return refused(
        `not merged: it has no checks${where}, and \`risk.requireChecks\` is not \`false\``,
      );
    }
  } else if (checks.state !== "passed") {
    return refused(`not merged: checks failed${where}`);
  }
  return undefined;
}

/**
 * Merges a change nightmill approved by itself, if it is still what was
 * approved and its checks passed. Its change requests in the project's other
 * repositories go with it: all are checked first, then the others are merged,
 * then it.
 */
export async function mergeApproved(
  scm: ScmHost,
  repo: RepoRef,
  change: PublishedChange,
  rules: RiskRules | undefined,
  /** How long ago it was approved. */
  elapsedMs: number,
  /**
   * Whether the change conflicts with its target branch, as the host says it
   * has to be merged; with `other`, its change request there.
   */
  conflicts: (other?: RelatedTarget) => Promise<{ target: string } | undefined>,
  related: readonly RelatedTarget[] = [],
): Promise<MergeResult> {
  const { state, headSha } = await scm.getChangeRequest(repo, change.id);
  if (state !== "open") return { state };
  if (!rules?.autoMerge) return refused("the project does not merge by itself any more");
  if (headSha !== change.sha) {
    return refused("not merged: there are new commits that nightmill has not rated");
  }
  const open: RelatedTarget[] = [];
  for (const other of related) {
    const where = ` in \`${other.change.name}\``;
    const found = await other.scm.getChangeRequest(other.repo, other.change.id);
    // Merged already, such as by an earlier try that stopped at this one.
    if (found.state === "merged") continue;
    if (found.state === "closed") {
      return refused(`not merged: the pull request${where} was closed`);
    }
    if (found.headSha !== other.change.sha) {
      return refused(`not merged: there are new commits${where} that nightmill has not rated`);
    }
    open.push(other);
  }
  const waiting = await checked(scm, repo, change.sha, rules, elapsedMs);
  if (waiting !== undefined) return waiting;
  for (const other of open) {
    const where = ` in \`${other.change.name}\``;
    const result = await checked(other.scm, other.repo, other.change.sha, rules, elapsedMs, where);
    if (result !== undefined) return result;
  }
  // Before any is merged: one that conflicts would leave the others merged alone.
  if (open.length > 0) {
    for (const other of open) {
      const conflict = await conflicts(other);
      if (conflict === undefined) continue;
      const reason = `not merged: the pull request in \`${other.change.name}\` conflicts with \`${conflict.target}\``;
      return { state: "conflict", reason, ...conflict, repository: other.change.name };
    }
    const conflict = await conflicts();
    if (conflict !== undefined) {
      return {
        state: "conflict",
        reason: `not merged: it conflicts with \`${conflict.target}\``,
        ...conflict,
      };
    }
  }

  for (const other of open) {
    const where = ` in \`${other.change.name}\``;
    const result = await other.scm.mergeChangeRequest(other.repo, other.change.id, {
      sha: other.change.sha,
      method: rules.mergeMethod,
    });
    if (result.merged) continue;
    if (result.retry && elapsedMs < CHECKS_END_MS) {
      return { state: "waiting", for: `${result.reason}${where}` };
    }
    return refused(`not merged: the pull request${where} could not be merged: ${result.reason}`);
  }
  const result = await scm.mergeChangeRequest(repo, change.id, {
    sha: change.sha,
    method: rules.mergeMethod,
  });
  if (result.merged) return { state: "merged" };
  if (result.retry && elapsedMs < CHECKS_END_MS) return { state: "waiting", for: result.reason };
  const merged = open.map(({ change: other }) => `\`${other.name}\``);
  const already =
    merged.length === 0 ? "" : ` (the pull requests in ${merged.join(", ")} are merged already)`;
  // Hosts say it in their own words; git knows.
  const conflict = await conflicts();
  if (conflict !== undefined) {
    return { state: "conflict", reason: `not merged: ${result.reason}${already}`, ...conflict };
  }
  return refused(`not merged: ${result.reason}${already}`);
}
