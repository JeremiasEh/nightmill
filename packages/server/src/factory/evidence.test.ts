import { describe, expect, it } from "vitest";
import { type Evidence, EvidenceSigner, evidenceComment, verifyEvidence } from "./evidence.js";

const evidence: Evidence = {
  format: "nightmill.evidence/v1",
  generatedAt: "2026-12-24T10:00:00.000Z",
  instance: { version: "1.0.0" },
  ticket: {
    id: "t1",
    externalId: "SHOP-12",
    title: "Thank @octocat for the **cart**",
    url: null,
    project: "shop",
    task: null,
    status: "done",
    createdAt: "2026-12-24T09:00:00.000Z",
  },
  change: {
    id: "7",
    url: "u",
    sha: "a",
    base: "b",
    branch: "nightmill/shop-12",
    related: [],
    files: ["a.ts"],
  },
  policy: {
    stages: [],
    protected: [],
    hiddenRepositories: [],
    autoApprove: null,
    organization: [],
    configHash: "0".repeat(64),
    recorded: null,
    changedDuringTicket: false,
  },
  risk: { level: "low", reasons: [] } as unknown as Evidence["risk"],
  criteria: [
    { text: "It adds", met: "yes", evidence: "a.ts" },
    { text: "It removes", met: "unclear", evidence: "" },
  ],
  breaches: [],
  reviews: [
    {
      stage: "implement.review",
      attempt: 1,
      at: "x",
      approved: true,
      kind: "review",
      feedback: ["Use ```fences```"],
    },
  ],
  decisions: [
    {
      at: "2026-12-24T09:30:00.000Z",
      by: { type: "user", name: "Ada" },
      stage: "implement",
      action: "approved",
      feedback: [],
    },
  ],
  runs: [
    {
      stage: "implement",
      attempt: 1,
      status: "succeeded",
      agent: "claude-code",
      model: "anthropic/claude-opus-5-5",
      failoverFrom: null,
      instructions: null,
      inputTokens: 1,
      outputTokens: 1,
      costMicroUsd: 1_234_567,
      startedAt: null,
      finishedAt: null,
      recordings: [],
    },
  ],
  costMicroUsd: 1_234_567,
};

describe("the evidence comment", () => {
  it("sums the package up, mentions nobody, and holds the record as it was signed", () => {
    const signer = new EvidenceSigner(Buffer.alloc(32, 1));
    const body = evidenceComment(signer.sign(evidence), "https://nightmill.example.com/tickets/t1");
    expect(body).toContain("- **Ticket:** SHOP-12: Thank @\u200boctocat for the \\*\\*cart\\*\\*");
    expect(body).toContain("- **Acceptance criteria:** 1 of 2 met");
    expect(body).toContain("- **Decisions:** approved by Ada (2026-12-24 09:30 UTC)");
    expect(body).toContain("- **Runs:** 1, with `anthropic/claude-opus-5-5`; $1.23");
    expect(body).toContain(`key \`${signer.keyId}\``);
    // The record's own backticks do not end the block.
    const json = body.match(/\n(`{4,})json\n([\s\S]*)\n\1\n/)?.[2] ?? "{}";
    expect(verifyEvidence(JSON.parse(json), signer.publicKey)).toBe(true);
  });

  it("links to the package where it is too large for a comment", () => {
    const large = { ...evidence, breaches: ["x".repeat(70_000)], signature: null };
    const body = evidenceComment(large, "https://nightmill.example.com/tickets/t1");
    expect(body).not.toContain("<details>");
    expect(body).toContain(
      "too large for a comment: download it from https://nightmill.example.com/tickets/t1",
    );
    expect(body).toContain("Not signed");
  });
});
