import type { FactoryConfig } from "@nightmill/core";
import { describe, expect, it } from "vitest";
import { checkReadiness, readinessAbout } from "./readiness.js";

const config = { stages: [{ name: "implement" }], tasks: [] } as unknown as FactoryConfig;
const repository = (files: Record<string, string>) => ({
  paths: Object.keys(files),
  read: async (path: string) => files[path],
});
const at = new Date("2026-12-28T00:00:00Z");

describe("readiness", () => {
  it("finds a repository ready that has what agents need", async () => {
    const readiness = await checkReadiness(
      repository({
        "factory.yaml": "",
        "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
        "pnpm-lock.yaml": "",
        "biome.json": "{}",
        "AGENTS.md": "# Notes",
        "README.md": "# Shop\n".repeat(12),
        ".github/workflows/ci.yml": "",
        "src/cart.ts": "",
        "src/cart.test.ts": "",
        "architecture.c4": "",
        "node_modules/x/x.test.js": "",
      }),
      { config, problem: null, path: "factory.yaml" },
      "abc",
      at,
    );
    expect(readiness).toMatchObject({ score: 100, level: "ready", commit: "abc" });
    expect(readiness.findings.every((finding) => finding.ok && finding.advice === null)).toBe(true);
    expect(readiness.findings.find(({ key }) => key === "tests")?.detail).toBe(
      "1 test file, such as `src/cart.test.ts`",
    );
    expect(readiness.findings.find(({ key }) => key === "test-command")?.detail).toBe(
      "with `npm test`",
    );
  });

  it("says what is missing, with advice", async () => {
    const readiness = await checkReadiness(
      repository({
        "package.json": JSON.stringify({
          scripts: { test: 'echo "Error: no test specified" && exit 1' },
        }),
        "README.md": "# Shop",
        "index.js": "",
      }),
      { config: null, problem: "factory.yaml does not exist on main", path: "factory.yaml" },
      "abc",
      at,
    );
    expect(readiness.score).toBe(0);
    expect(readiness.level).toBe("not-ready");
    const missing = Object.fromEntries(
      readiness.findings.filter(({ ok }) => !ok).map(({ key, detail }) => [key, detail]),
    );
    expect(missing).toEqual({
      factory: "factory.yaml does not exist on main",
      tests: "no test files found",
      "test-command": "no test command found",
      ci: "no CI configuration found",
      instructions: "no AGENTS.md",
      readme: "`README.md`, 1 line",
      lockfile: "`package.json` without a lock file",
      lint: "no linter or formatter configuration found",
      architecture: "no architecture model",
    });
    const tests = readiness.findings.find(({ key }) => key === "tests");
    expect(tests?.advice).toMatch(/^Add automated tests/);
    expect(readinessAbout(tests as never, "shop")).toMatch(
      /^nightmill's readiness check of shop found: \*\*It has tests\*\*: not yet \(no test files found\)\./,
    );
  });

  it("knows the usual ways of other languages", async () => {
    const readiness = await checkReadiness(
      repository({
        "go.mod": "module shop",
        "go.sum": "",
        "cart/cart_test.go": "",
        ".gitlab-ci.yml": "",
        ".golangci.yml": "",
        "CLAUDE.md": "",
      }),
      { config, problem: null, path: "factory.yaml" },
      "abc",
      at,
    );
    const ok = readiness.findings.filter((finding) => finding.ok).map(({ key }) => key);
    expect(ok).toEqual([
      "factory",
      "tests",
      "test-command",
      "ci",
      "instructions",
      "lockfile",
      "lint",
    ]);
    // 15 + 25 + 15 + 15 + 10 + 5 + 5 of 100.
    expect(readiness).toMatchObject({ score: 90, level: "ready" });
    const python = await checkReadiness(
      repository({
        "pyproject.toml": "[tool.pytest.ini_options]\n",
        "tests/test_cart.py": "",
        Makefile: "lint:\n\truff .\n",
      }),
      { config, problem: null, path: "factory.yaml" },
      "abc",
      at,
    );
    expect(python.findings.find(({ key }) => key === "test-command")?.detail).toBe(
      "with pytest in `pyproject.toml`",
    );
    expect(python.findings.find(({ key }) => key === "lockfile")?.ok).toBe(false);
  });
});
