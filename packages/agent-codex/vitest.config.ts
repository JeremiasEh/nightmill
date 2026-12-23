import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "agent-codex",
    include: ["src/**/*.test.ts"],
  },
});
