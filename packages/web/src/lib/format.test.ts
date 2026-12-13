import { describe, expect, it } from "vitest";
import { formatAge, formatCost, formatDuration } from "./format.js";

describe("format", () => {
  it("shows small costs as more than nothing", () => {
    expect([0, 1, 10_000, 498_066, 1_234_500_000].map(formatCost)).toEqual([
      "$0.00",
      "< $0.01",
      "$0.01",
      "$0.50",
      "$1,234.50",
    ]);
  });

  it("shows durations in at most two units", () => {
    const seconds = [-5, 42, 425, 11_400, 187_200];
    expect(seconds.map((value) => formatDuration(value * 1000))).toEqual([
      "0s",
      "42s",
      "7m 5s",
      "3h 10m",
      "2d 4h",
    ]);
  });

  it("shows ages in one unit, also if the clocks differ", () => {
    const now = Date.parse("2026-01-02T12:00:00Z");
    expect(formatAge("2026-01-02T12:00:20Z", now)).toBe("just now");
    expect(formatAge("2026-01-02T09:30:00Z", now)).toBe("2h ago");
  });
});
