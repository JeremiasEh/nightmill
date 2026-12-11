import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "agent-claude-code",
    include: ["src/**/*.test.ts"],
  },
});
