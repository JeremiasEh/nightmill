import { describe, expect, it } from "vitest";
import { type Condition, type Facts, holds, looksAtRisk } from "./condition.js";

const facts = (more: Partial<Facts> = {}): Facts => ({
  paths: ["payments/card.ts", "README.md"],
  labels: ["PCI"],
  risk: { level: "medium", reasons: [] },
  ...more,
});

describe("conditions", () => {
  it("test changed files, labels and risk, each field of a condition together", () => {
    expect(holds({ paths: ["payments/**"] }, facts())).toBe(true);
    expect(holds({ paths: ["billing/**"] }, facts())).toBe(false);
    expect(holds({ paths: ["README.md"] }, facts())).toBe(true);
    expect(holds({ labels: ["pci"] }, facts())).toBe(true);
    expect(holds({ labels: ["docs"] }, facts())).toBe(false);
    expect(holds({ risk: { atLeast: "medium" } }, facts())).toBe(true);
    expect(holds({ risk: { atLeast: "high" } }, facts())).toBe(false);
    expect(holds({ risk: { atMost: "low" } }, facts())).toBe(false);
    expect(holds({ paths: ["payments/**"], labels: ["docs"] }, facts())).toBe(false);
    expect(holds({}, facts())).toBe(true);
  });

  it("combine with any, all and not", () => {
    const pci: Condition = {
      paths: ["payments/**"],
      any: [{ labels: ["security"] }, { risk: { atLeast: "medium" } }],
    };
    expect(holds(pci, facts())).toBe(true);
    expect(holds(pci, facts({ risk: { level: "low", reasons: [] } }))).toBe(false);
    expect(holds({ not: { labels: ["pci"] } }, facts())).toBe(false);
    expect(holds({ all: [{ labels: ["pci"] }, { paths: ["x"] }] }, facts())).toBe(false);
  });

  it("are unknown where a fact is, and run the stage then, unless another part rules it out", () => {
    const unknown = facts({ paths: undefined, risk: undefined });
    expect(holds({ paths: ["payments/**"] }, unknown)).toBeUndefined();
    expect(holds({ not: { paths: ["payments/**"] } }, unknown)).toBeUndefined();
    expect(holds({ risk: { atLeast: "high" } }, unknown)).toBeUndefined();
    // Known to be false, whatever the rest says.
    expect(holds({ paths: ["payments/**"], labels: ["docs"] }, unknown)).toBe(false);
    expect(holds({ any: [{ labels: ["pci"] }, { paths: ["x"] }] }, unknown)).toBe(true);
  });

  it("say whether they look at the risk", () => {
    expect(looksAtRisk({ any: [{ labels: ["a"] }, { not: { risk: { atMost: "low" } } }] })).toBe(
      true,
    );
    expect(looksAtRisk({ paths: ["a"] })).toBe(false);
  });
});
