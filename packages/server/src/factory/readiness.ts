import type { FactoryConfig } from "@nightmill/core";
import { isModelFile } from "../architecture/model.js";

/**
 * How ready a repository is for nightmill to work on: what agents need to
 * succeed and what lets nightmill tell good work from bad. Read from the files
 * of the default branch only, without running anything, so it is quick and
 * safe for any repository.
 */

export type ReadinessKey =
  | "factory"
  | "tests"
  | "test-command"
  | "ci"
  | "instructions"
  | "readme"
  | "lockfile"
  | "lint"
  | "architecture";

export interface ReadinessFinding {
  key: ReadinessKey;
  title: string;
  ok: boolean;
  /** How much it counts, out of the sum of all weights. */
  weight: number;
  /** What was found, or what is missing. */
  detail: string;
  /** For what is missing: what to do, written as a ticket. */
  advice: string | null;
}

export interface Readiness {
  /** 0 to 100. */
  score: number;
  /** `ready` from 80, `partly` from 50. */
  level: "ready" | "partly" | "not-ready";
  findings: ReadinessFinding[];
  /** The commit it read. */
  commit: string;
  checkedAt: string;
}

/** What it reads of the repository: its paths, and some small files. */
export interface RepositoryFiles {
  paths: readonly string[];
  read(path: string): Promise<string | undefined>;
}

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const inVendor = (path: string) =>
  /(^|\/)(node_modules|vendor|third_party|\.git|dist|build|target)\//.test(path);

const TEST_FILE =
  /(\.(test|spec)\.[cm]?[jt]sx?$)|(_test\.(go|py|exs?)$)|(^|\/)test_[^/]+\.py$|(Tests?\.(java|kt|cs|swift)$)|(_spec\.rb$)|(^|\/)(tests?|spec|__tests__)\/[^/]+\.[a-z]+$/;

const CI = [
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
  /^\.gitlab-ci\.ya?ml$/,
  /^bitbucket-pipelines\.yml$/,
  /^Jenkinsfile$/,
  /^\.circleci\/config\.ya?ml$/,
  /^azure-pipelines\.ya?ml$/,
  /^\.buildkite\/[^/]+\.ya?ml$/,
  /^\.woodpecker(\.ya?ml|\/[^/]+\.ya?ml)$/,
];

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "mix.lock",
  "packages.lock.json",
  "gradle.lockfile",
  "Package.resolved",
]);

const MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Pipfile",
  "Cargo.toml",
  "go.mod",
  "Gemfile",
  "composer.json",
  "mix.exs",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Package.swift",
]);

const LINT = [
  /^(\.eslintrc(\.[a-z]+)?|eslint\.config\.[cm]?[jt]s)$/,
  /^biome\.jsonc?$/,
  /^(\.prettierrc(\.[a-z]+)?|prettier\.config\.[cm]?js)$/,
  /^(ruff|\.ruff)\.toml$/,
  /^\.flake8$/,
  /^\.golangci\.ya?ml$/,
  /^(rustfmt|\.rustfmt|clippy|\.clippy)\.toml$/,
  /^\.rubocop\.yml$/,
  /^\.editorconfig$/,
  /^(checkstyle|\.scalafmt)\.(xml|conf)$/,
  /^\.swiftlint\.yml$/,
  /^deno\.jsonc?$/,
];

const INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md", ".cursorrules"];

/** Whether the repository says how to run its tests, by a manifest or a Makefile. */
async function testCommand(files: RepositoryFiles, top: Set<string>): Promise<string | undefined> {
  if (top.has("package.json")) {
    const text = await files.read("package.json");
    try {
      const scripts = (JSON.parse(text ?? "{}") as { scripts?: Record<string, unknown> }).scripts;
      const test = scripts?.test;
      if (typeof test === "string" && !/no test specified/.test(test)) return "`npm test`";
    } catch {
      // Not readable: as if it had none.
    }
  }
  for (const make of [
    "Makefile",
    "makefile",
    "GNUmakefile",
    "justfile",
    "Justfile",
    "Taskfile.yml",
  ]) {
    if (!top.has(make)) continue;
    if (/^\s*(test|check)\s*:/m.test((await files.read(make)) ?? "")) return `\`${make}\``;
  }
  if (top.has("pyproject.toml")) {
    const text = (await files.read("pyproject.toml")) ?? "";
    if (/pytest|unittest|\[tool\.hatch\.envs\.[^\]]*test/.test(text))
      return "pytest in `pyproject.toml`";
  }
  if (top.has("tox.ini") || top.has("noxfile.py") || top.has("pytest.ini"))
    return "tox, nox or pytest";
  if (top.has("go.mod")) return "`go test`";
  if (top.has("Cargo.toml")) return "`cargo test`";
  if (top.has("pom.xml")) return "Maven";
  if (top.has("build.gradle") || top.has("build.gradle.kts")) return "Gradle";
  if (top.has("mix.exs")) return "`mix test`";
  if (top.has("Package.swift")) return "`swift test`";
  if (top.has("Rakefile") || top.has(".rspec")) return "Rake or RSpec";
  return undefined;
}

/** Reads how ready the repository is; `factory` is the project's factory.yaml as nightmill read it, or why not. */
export async function checkReadiness(
  files: RepositoryFiles,
  factory: { config: FactoryConfig | null; problem: string | null; path: string },
  commit: string,
  now = new Date(),
): Promise<Readiness> {
  const paths = files.paths.filter((path) => !inVendor(path));
  const top = new Set(paths.filter((path) => !path.includes("/")));
  const findings: ReadinessFinding[] = [];
  const add = (finding: ReadinessFinding) => findings.push(finding);

  add({
    key: "factory",
    title: "nightmill knows how to work on it",
    weight: 15,
    ok: factory.config !== null,
    detail:
      factory.config !== null
        ? `\`${factory.path}\` with ${factory.config.stages.length} stage${factory.config.stages.length === 1 ? "" : "s"}`
        : (factory.problem ?? `\`${factory.path}\` is missing`),
    advice:
      factory.config !== null
        ? null
        : `Add a valid \`${factory.path}\` that says how nightmill works on this repository: its stages, their gates and the risk it may take by itself.`,
  });

  const tests = paths.filter((path) => TEST_FILE.test(path));
  add({
    key: "tests",
    title: "It has tests",
    weight: 25,
    ok: tests.length > 0,
    detail:
      tests.length > 0
        ? `${tests.length} test file${tests.length === 1 ? "" : "s"}, such as \`${tests[0]}\``
        : "no test files found",
    advice:
      tests.length > 0
        ? null
        : "Add automated tests for the main behaviour, with the test framework usual for the language, so that agents can check their changes and reviewers can trust them. Start with what breaks most often.",
  });

  const command = await testCommand(files, top);
  add({
    key: "test-command",
    title: "Its tests run with one command",
    weight: 15,
    ok: command !== undefined,
    detail: command !== undefined ? `with ${command}` : "no test command found",
    advice:
      command !== undefined
        ? null
        : "Make the tests run with one well-known command, such as a `test` script in `package.json` or a `test` target in a `Makefile`, and say it in the README.",
  });

  const ci = paths.filter((path) => CI.some((pattern) => pattern.test(path)));
  add({
    key: "ci",
    title: "Changes are checked by CI",
    weight: 15,
    ok: ci.length > 0,
    detail: ci.length > 0 ? `\`${ci[0]}\`` : "no CI configuration found",
    advice:
      ci.length > 0
        ? null
        : "Add a CI pipeline that builds the project and runs its tests and linters on every pull request, so that nightmill merges only what passed.",
  });

  const instructions = INSTRUCTIONS.filter((path) => paths.includes(path));
  add({
    key: "instructions",
    title: "Agents are told how to work in it",
    weight: 10,
    ok: instructions.length > 0,
    detail:
      instructions.length > 0
        ? instructions.map((path) => `\`${path}\``).join(", ")
        : "no AGENTS.md",
    advice:
      instructions.length > 0
        ? null
        : "Add an `AGENTS.md` that tells coding agents how to build, test and lint the project, its conventions, and what not to touch.",
  });

  const readme = [...top].find((path) => /^readme(\.[a-z]+)?$/i.test(path));
  const readmeLines =
    readme === undefined ? 0 : ((await files.read(readme)) ?? "").split("\n").length;
  add({
    key: "readme",
    title: "It explains itself",
    weight: 5,
    ok: readmeLines >= 10,
    detail:
      readme === undefined
        ? "no README"
        : `\`${readme}\`, ${readmeLines} line${readmeLines === 1 ? "" : "s"}`,
    advice:
      readmeLines >= 10
        ? null
        : "Write a README that says what the project does, how to set it up, run it and test it.",
  });

  const manifests = paths.filter((path) => MANIFESTS.has(base(path)));
  const locks = paths.filter((path) => LOCKFILES.has(base(path)));
  add({
    key: "lockfile",
    title: "Its dependencies are pinned",
    weight: 5,
    ok: manifests.length === 0 || locks.length > 0,
    detail:
      manifests.length === 0
        ? "no dependency manifest"
        : locks.length > 0
          ? `\`${locks[0]}\``
          : `\`${manifests[0]}\` without a lock file`,
    advice:
      manifests.length === 0 || locks.length > 0
        ? null
        : "Commit the lock file of the package manager, so that every run installs the same versions as CI.",
  });

  const lint = [...top].filter((path) => LINT.some((pattern) => pattern.test(path)));
  add({
    key: "lint",
    title: "Style is checked by a tool",
    weight: 5,
    ok: lint.length > 0,
    detail: lint.length > 0 ? `\`${lint[0]}\`` : "no linter or formatter configuration found",
    advice:
      lint.length > 0
        ? null
        : "Add a linter and formatter with a configuration in the repository, and run them in CI, so that agents follow the same style as people.",
  });

  const model = paths.filter(isModelFile);
  add({
    key: "architecture",
    title: "Its architecture is written down",
    weight: 5,
    ok: model.length > 0,
    detail: model.length > 0 ? `\`${model[0]}\`` : "no architecture model",
    advice:
      model.length > 0
        ? null
        : "Describe the architecture as a LikeC4 model (`architecture.c4`): its parts, how they depend on each other and what talks to the outside, so that agents and reviewers can see what a change affects.",
  });

  const total = findings.reduce((sum, finding) => sum + finding.weight, 0);
  const earned = findings.reduce((sum, finding) => sum + (finding.ok ? finding.weight : 0), 0);
  const score = Math.round((earned / total) * 100);
  return {
    score,
    level: score >= 80 ? "ready" : score >= 50 ? "partly" : "not-ready",
    findings,
    commit,
    checkedAt: now.toISOString(),
  };
}

/** A ticket's text for a finding: why it matters, what to do. */
export function readinessAbout(finding: ReadinessFinding, project: string): string {
  return [
    `nightmill's readiness check of ${project} found: **${finding.title}**: not yet (${finding.detail}).`,
    "",
    finding.advice ?? "",
    "",
    "Keep the change small and in the style of the repository. If it does not fit this repository, change nothing and say why.",
  ].join("\n");
}
