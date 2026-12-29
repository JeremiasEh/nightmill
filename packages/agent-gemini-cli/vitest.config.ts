import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "agent-gemini-cli",
    include: ["src/**/*.test.ts"],
  },
});
