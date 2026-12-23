import { describe, expect, it } from "vitest";
import { parseVerdict, REVIEWER, reviewComment, reviewPrompt } from "./agent-review.js";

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

describe("the tests of each criterion", () => {
  it("are read, and shown in the verification's comment, also where there are none", () => {
    const verdict = parseVerdict(
      block({
        verdict: "approve",
        criteria: [
          {
            text: "Shows the time",
            met: "yes",
            evidence: "Tried it.",
            tests: ["src/app.test.js: GET /time"],
          },
          { text: "In UTC", met: "yes", evidence: "Read the code.", tests: [] },
          { text: "Odd", met: "yes", evidence: "", tests: "not a list" },
        ],
      }),
    );
    expect(verdict?.criteria).toEqual([
      {
        text: "Shows the time",
        met: "yes",
        evidence: "Tried it.",
        tests: ["src/app.test.js: GET /time"],
      },
      { text: "In UTC", met: "yes", evidence: "Read the code." },
      { text: "Odd", met: "yes", evidence: "" },
    ]);
    if (verdict === undefined) throw new Error("no verdict");
    const comment = reviewComment("b".repeat(40), { ...verdict, verification: true });
    expect(comment).toContain(
      "- met: Shows the time (Tried it.); tested by `src/app.test.js: GET /time`",
    );
    expect(comment).toContain("- met: In UTC (Read the code.); no test checks it");
  });
});

describe("the review prompt", () => {
  it("has the reviewer check exactly the acceptance criteria, and send back what is not met", () => {
    const prompt = reviewPrompt({
      assignment: "# Ticket\n\n## Acceptance criteria\n\n1. The cart shows the currency",
      instructions: "Check it.",
      base: "abc",
    });
    expect(prompt).toContain(
      'if the assignment has a section "Acceptance criteria", exactly those',
    );
    expect(prompt).toContain("an acceptance criterion that is not met");
    expect(prompt).not.toContain("other repositories");
  });

  it("names the work in the project's other repositories as part of the work", () => {
    const prompt = reviewPrompt({
      assignment: "# Ticket",
      instructions: "Check it.",
      base: "abc",
      elsewhere: [{ name: "lib", tag: "nightmill/repos/lib", base: "nightmill/bases/lib" }],
    });
    expect(prompt).toContain("It changed the project's other repositories, too.");
    expect(prompt).toContain("- `lib`: `git diff nightmill/bases/lib nightmill/repos/lib`");
    expect(prompt).toContain("such as `lib:src/index.ts`");
  });
});
