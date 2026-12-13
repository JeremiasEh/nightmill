import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "git",
    include: ["src/**/*.test.ts"],
    // Each test starts dozens of git processes, which is slow in an agent's sandbox.
    testTimeout: 30_000,
  },
});
