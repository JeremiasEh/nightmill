import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "server",
    include: ["src/**/*.test.ts"],
    // The engine tests create and migrate their own database and wait for the queue.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
