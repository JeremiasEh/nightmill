import { describe, expect, it } from "vitest";
import { isGateMode } from "./index.js";

describe("isGateMode", () => {
  it.each(["auto", "review", "manual"])("accepts %s", (mode) => {
    expect(isGateMode(mode)).toBe(true);
  });

  it.each(["Auto", "", "skip", 1, null, undefined])("rejects %s", (value) => {
    expect(isGateMode(value)).toBe(false);
  });
});
