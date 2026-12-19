import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("the Grafana dashboard in examples/", () => {
  it("asks only for metrics that nightmill has", () => {
    const dashboard = JSON.parse(read("../../../../examples/grafana/nightmill.json")) as {
      panels: { title: string; targets: { expr: string }[] }[];
    };
    // What metrics.ts reports: each family, and the series of histograms and summaries.
    const families = [...read("./metrics.ts").matchAll(/"(nightmill_[a-z_]+)"/g)].map(
      (match) => match[1] as string,
    );
    const known = new Set(
      families.flatMap((name) => [name, `${name}_bucket`, `${name}_sum`, `${name}_count`]),
    );
    const asked = dashboard.panels.flatMap(({ title, targets }) =>
      targets.flatMap(({ expr }) =>
        [...expr.matchAll(/nightmill_[a-z_]+/g)].map((match) => ({ title, metric: match[0] })),
      ),
    );
    expect(asked.length).toBeGreaterThan(10);
    expect(asked.filter(({ metric }) => !known.has(metric))).toEqual([]);
  });
});
