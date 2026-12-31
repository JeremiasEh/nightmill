import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "agent-custom",
    include: ["src/**/*.test.ts"],
  },
});
