import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "scm-gitlab",
    include: ["src/**/*.test.ts"],
  },
});
