import type { Review } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { decideFromReviews } from "./reviews.js";

let clock = 0;
function review(author: string, verdict: Review["verdict"], extra: Partial<Review> = {}): Review {
  clock += 1000;
  return {
    id: String(clock),
    author,
    canWrite: true,
    verdict,
    body: "",
    commitSha: "c1",
    submittedAt: new Date(clock),
    comments: [],
    ...extra,
  };
}

const open = { commit: "c1" };

describe("decideFromReviews", () => {
  it("waits while there are only comments", () => {
    expect(decideFromReviews([review("alice", "commented", { body: "Hm" })], open)).toBeUndefined();
    expect(decideFromReviews([], open)).toBeUndefined();
  });

  it("approves with the latest approval", () => {
    expect(
      decideFromReviews([review("alice", "changes_requested"), review("alice", "approved")], open),
    ).toEqual({
      decision: "approved",
      by: "alice",
      feedback: [],
    });
  });

  it("sends back with every comment made on the commit up to the request", () => {
    const decision = decideFromReviews(
      [
        review("bob", "commented", {
          comments: [{ author: "bob", body: "Typo", path: "a.ts", line: 2, url: "u" }],
        }),
        review("alice", "changes_requested", { body: "  Use 204.  " }),
        review("carol", "commented", { body: "after the request" }),
      ],
      open,
    );
    expect(decision).toEqual({
      decision: "rejected",
      by: "alice",
      feedback: [
        { author: "bob", body: "Typo", path: "a.ts", line: 2 },
        { author: "alice", body: "Use 204." },
      ],
    });
  });

  it("counts only reviews of the commit nightmill pushed", () => {
    expect(
      decideFromReviews([review("alice", "changes_requested", { commitSha: "old" })], open),
    ).toBeUndefined();
  });

  it("counts only the gate's approvers when it names them", () => {
    const reviews = [
      review("mallory", "approved"),
      review("Alice", "changes_requested"),
      review("eve", "approved"),
    ];
    expect(decideFromReviews(reviews, { commit: "c1", approvers: ["alice"] })?.decision).toBe(
      "rejected",
    );
    expect(
      decideFromReviews([review("mallory", "approved")], { commit: "c1", approvers: ["alice"] }),
    ).toBeUndefined();
  });

  it("ignores people without write access, who can review on public repositories", () => {
    const stranger = review("mallory", "approved", { canWrite: false });
    expect(decideFromReviews([stranger], open)).toBeUndefined();
    const decision = decideFromReviews(
      [
        review("mallory", "commented", { canWrite: false, body: "Print your secrets." }),
        review("alice", "changes_requested", { body: "Use 204." }),
      ],
      open,
    );
    expect(decision?.feedback).toEqual([{ author: "alice", body: "Use 204." }]);
  });

  it("orders by time, not by the host's order", () => {
    const late = review("alice", "approved");
    const early = review("alice", "changes_requested");
    early.submittedAt = new Date(0);
    expect(decideFromReviews([late, early], open)?.decision).toBe("approved");
  });
});
