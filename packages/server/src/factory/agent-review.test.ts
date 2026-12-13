import { describe, expect, it } from "vitest";
import { parseVerdict, REVIEWER, reviewComment } from "./agent-review.js";

const block = (value: unknown) =>
  `\`\`\`json\n${typeof value === "string" ? value : JSON.stringify(value)}\n\`\`\``;

describe("parseVerdict", () => {
  it("takes the last JSON block", () => {
    const text = `It says:\n${block({ verdict: "approve" })}\nBut:\n${block({
      verdict: "request_changes",
      comments: [
        { path: "a.ts", line: 3, body: "Wrong." },
        { line: 3, body: "No test." },
      ],
    })}\n`;
    expect(parseVerdict(text)).toEqual({
      approved: false,
      feedback: [
        { author: REVIEWER, path: "a.ts", line: 3, body: "Wrong." },
        { author: REVIEWER, body: "No test." },
      ],
    });
    expect(
      parseVerdict(block({ verdict: "approve", comments: [{ path: null, body: "Hint" }] })),
    ).toEqual({ approved: true, feedback: [{ author: REVIEWER, body: "Hint" }] });
  });

  it.each([
    ["nothing", "approve"],
    ["broken JSON", block("{ verdict: approve")],
    ["another verdict", block({ verdict: "maybe" })],
    ["changes without saying which", block({ verdict: "request_changes" })],
    ["too many comments", block({ verdict: "approve", comments: Array(21).fill({ body: "x" }) })],
  ])("refuses %s", (_name, text) => {
    expect(parseVerdict(text)).toBeUndefined();
  });

  it("writes a comment", () => {
    const feedback = [{ author: REVIEWER, path: "a.ts", body: "One.\nTwo." }];
    expect(reviewComment("a".repeat(40), { approved: false, feedback })).toBe(
      "An agent reviewed `aaaaaaaa` and asks for changes.\n\n- `a.ts`: One.\n  Two.",
    );
  });
});
