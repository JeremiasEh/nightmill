import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "agent-opencode",
    include: ["src/**/*.test.ts"],
  },
});
