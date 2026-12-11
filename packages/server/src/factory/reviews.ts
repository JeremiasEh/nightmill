import type { Feedback } from "@nightmill/core";
import type { Review } from "@nightmill/sdk";

export interface ReviewDecision {
  decision: "approved" | "rejected";
  /** Who decided: the author of the deciding review. */
  by: string;
  feedback: Feedback[];
}

/**
 * Reads a gate's decision from the reviews of a change request. Only reviews
 * of the commit nightmill pushed count, so the reviews of an earlier round
 * do not decide again. The latest approval or change request decides; with
 * `approvers`, only theirs. When changes are requested, the feedback is that
 * review and every comment made on the commit before it.
 */
export function decideFromReviews(
  reviews: readonly Review[],
  options: { commit: string; approvers: readonly string[] },
): ReviewDecision | undefined {
  const allowed = (author: string) =>
    options.approvers.length === 0 ||
    options.approvers.some((approver) => approver.toLowerCase() === author.toLowerCase());
  const current = reviews
    .filter((review) => review.commitSha === options.commit)
    .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());
  const deciding = current
    .filter((review) => review.verdict !== "commented" && allowed(review.author))
    .at(-1);
  if (deciding === undefined) return undefined;
  if (deciding.verdict === "approved")
    return { decision: "approved", by: deciding.author, feedback: [] };

  const feedback: Feedback[] = [];
  for (const review of current) {
    if (review.submittedAt > deciding.submittedAt) break;
    if (review.verdict === "approved") continue;
    if (review.body.trim() !== "")
      feedback.push({ author: review.author, body: review.body.trim() });
    for (const comment of review.comments) {
      feedback.push({
        author: comment.author,
        body: comment.body,
        ...(comment.path === undefined ? {} : { path: comment.path }),
        ...(comment.line === undefined ? {} : { line: comment.line }),
      });
    }
  }
  return { decision: "rejected", by: deciding.author, feedback };
}
