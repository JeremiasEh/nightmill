import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "db",
    include: ["src/**/*.test.ts"],
    // Each test file creates and migrates its own database.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
