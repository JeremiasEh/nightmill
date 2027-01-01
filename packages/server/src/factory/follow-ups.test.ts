import { describe, expect, it } from "vitest";
import { followUpAbout, parseFollowUps } from "./follow-ups.js";

const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

describe("follow-ups", () => {
  it("takes the proposals out of the summary, at most three, each title once", () => {
    const block = fenced({
      followUps: [
        { title: "One", why: "a" },
        { title: "one", why: "again" },
        { title: "Two\n  lines", why: "b" },
        { title: "Three", why: "c" },
        { title: "Four", why: "d" },
      ],
    });
    const { proposals, rest } = parseFollowUps(`Done.\n\n${block}\n`);
    expect(proposals.map(({ title }) => title)).toEqual(["One", "Two lines", "Three"]);
    expect(rest).toBe("Done.");
  });

  it("leaves other blocks, and what does not parse, in the summary", () => {
    const questions = fenced({ questions: [{ question: "405?" }] });
    const broken = "```json\n{ followUps: nope }\n```";
    for (const summary of [`Asking.\n\n${questions}`, `Hm.\n\n${broken}`, "No block."]) {
      expect(parseFollowUps(summary)).toEqual({ proposals: [], rest: summary });
    }
    // Both: the questions stay, for the question parser to find last.
    const both = parseFollowUps(
      `x\n\n${fenced({ followUps: [{ title: "T", why: "w" }] })}\n\n${questions}`,
    );
    expect(both.proposals).toHaveLength(1);
    expect(both.rest).toContain('"questions"');
    expect(both.rest).not.toContain("followUps");
  });

  it("tells the task's agent where a proposal came from, and to check it", () => {
    const about = followUpAbout({
      title: "Count misses",
      body: "Only hits count.",
      project: "shop",
      ticket: "SHOP-12",
      ticketTitle: "Cache",
    });
    expect(about).toMatch(/^# Count misses\n\nOnly hits count\.\n\n/);
    expect(about).toContain('shop/SHOP-12, "Cache"');
    expect(about).toContain("check it against the code");
  });
});
