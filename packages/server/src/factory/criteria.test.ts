import { describe, expect, it } from "vitest";
import { acceptanceCriteria, criteriaNote } from "./criteria.js";

describe("acceptance criteria", () => {
  it("are the list under a heading", () => {
    const text = [
      "Some intro.",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] The cart shows the currency",
      "- [x] An empty cart says so,",
      "  with a link to the shop",
      "  - also on mobile",
      "1. Prices round to cents",
      "",
      "## Notes",
      "- not a criterion",
    ].join("\n");
    expect(acceptanceCriteria(text)).toEqual([
      "The cart shows the currency",
      "An empty cart says so, with a link to the shop; also on mobile",
      "Prices round to cents",
    ]);
  });

  it("are the items under a list item of that name, as the story preset writes them", () => {
    const story = [
      '- **Story:** "As a buyer, I want …"',
      "- **Acceptance criteria:**",
      "  1. `GET /cart` answers 200 with `currency`",
      "  2. An unknown cart answers 404",
      "- **Out of scope:** discounts",
    ].join("\n");
    expect(acceptanceCriteria(story)).toEqual([
      "`GET /cart` answers 200 with `currency`",
      "An unknown cart answers 404",
    ]);
  });

  it("are none without such a list, and never too many or too long", () => {
    expect(acceptanceCriteria("Shop.\n\nAcceptance criteria:\n- People can pay")).toEqual([
      "People can pay",
    ]);
    expect(acceptanceCriteria("Fix the typo in the README.")).toEqual([]);
    expect(acceptanceCriteria("Acceptance criteria\n\nIt works.")).toEqual([]);
    const many = [
      "### ACCEPTANCE CRITERIA:",
      ...Array.from({ length: 30 }, (_, i) => `* c${i} ${"x".repeat(600)}`),
    ];
    const found = acceptanceCriteria(many.join("\n"));
    expect(found).toHaveLength(20);
    expect(found[0]).toHaveLength(500);
  });

  it("are told to the agent, numbered", () => {
    expect(criteriaNote(["A", "B"], "from `docs/stories/x.md`")).toBe(
      "## Acceptance criteria\n\nThe ticket is done when each of these holds (from `docs/stories/x.md`). Make sure each one does, and check it where you can, such as with a test:\n\n1. A\n2. B",
    );
  });
});
