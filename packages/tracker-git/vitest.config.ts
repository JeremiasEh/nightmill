import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "tracker-git",
    include: ["src/**/*.test.ts"],
  },
});
