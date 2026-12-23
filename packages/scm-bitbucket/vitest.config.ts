import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "scm-bitbucket",
    include: ["src/**/*.test.ts"],
  },
});
