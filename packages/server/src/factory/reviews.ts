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
 * do not decide again, and only reviews of people who may: the `approvers`
 * if the gate names them, otherwise everyone with write access. On a public
 * repository anyone can review; their reviews neither decide nor reach the
 * agent. The latest approval or change request decides. When changes are
 * requested, the feedback is that review and every comment made on the commit
 * before it.
 */
export function decideFromReviews(
  reviews: readonly Review[],
  options: { commit: string; approvers?: readonly string[] },
): ReviewDecision | undefined {
  const named = options.approvers?.map((approver) => approver.toLowerCase());
  const allowed = (review: Review) =>
    named === undefined ? review.canWrite : named.includes(review.author.toLowerCase());
  const current = reviews
    .filter((review) => review.commitSha === options.commit && (review.canWrite || allowed(review)))
    .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());
  const deciding = current
    .filter((review) => review.verdict !== "commented" && allowed(review))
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
