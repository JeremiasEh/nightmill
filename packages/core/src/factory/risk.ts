/**
 * How risky a change is, from its diff alone. Fixed rules and no model: what
 * an agent writes into its code or its summary cannot talk the risk down.
 */
import { matchesGlob } from "node:path/posix";

/** From harmless to what somebody has to look at closely. */
export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export interface RiskRules {
  /** Paths or globs that are always of high risk in this project. */
  critical: string[];
  /** Paths or globs that do not count, such as documentation. */
  harmless: string[];
  /** More changed lines than this are of medium risk. */
  maxLines: number;
  /** Up to this risk, `auto` gates let a change pass. */
  auto: RiskLevel;
  /** Paths or globs of what else instructs agents, besides the files that always do. */
  instructions: string[];
  /** Who decides about changes of high risk, in place of the gate's approvers. */
  approvers: string[];
}

/** For projects that say nothing about risk. It is shown, but changes no gate. */
export const DEFAULT_RISK: RiskRules = {
  critical: [],
  harmless: ["docs/**", "**/*.md"],
  maxLines: 300,
  auto: "low",
  instructions: [],
  approvers: [],
};

export interface ChangedFile {
  path: string;
  /** Where it was before, if it was moved. */
  from?: string;
  added: number;
  deleted: number;
  /** Whether the file is gone. */
  removed?: boolean;
}

export interface RiskReason {
  level: RiskLevel;
  text: string;
  paths: string[];
  /** It is about the change as a whole, not about each of these files. */
  overall?: true;
}

export interface Risk {
  level: RiskLevel;
  /** Why, the most serious first. */
  reasons: RiskReason[];
}

/** They tell the next runs what to do, so they count even where Markdown is harmless. */
const INSTRUCTIONS =
  /(^|\/)(factory\.ya?ml|claude\.md|agents\.md)$|^\.(nightmill|claude)\/(?!tickets\/)/i;

const BUILT_IN: { level: RiskLevel; text: string; path: RegExp }[] = [
  {
    level: "high",
    text: "changes the database's structure",
    path: /(^|\/)(migrations?|db\/migrate)\//i,
  },
  {
    level: "high",
    text: "changes what runs in CI",
    path: /^\.(github\/(workflows|actions)|circleci|gitlab)\/|(^|\/)(\.gitlab-ci\.ya?ml|jenkinsfile|azure-pipelines\.ya?ml)$/i,
  },
  {
    level: "high",
    text: "touches login, permissions or secrets",
    path: /(^|[/_.-])(auth|authn|authz|authentication|authorization|login|passwords?|secrets?|credentials?|crypto|permissions?|oauth|oidc|saml|rbac|acl|\.env)([/_.-]|$)/i,
  },
  {
    level: "medium",
    text: "changes dependencies",
    path: /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|go\.(mod|sum)|cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|gemfile(\.lock)?|composer\.(json|lock)|[^/]+\.csproj)$/i,
  },
  {
    level: "medium",
    text: "changes how it is built or run",
    path: /(^|\/)((docker|container)file[^/]*|[^/]+\.dockerfile|(docker-)?compose[^/]*\.ya?ml|makefile|[^/]+\.tf|helm\/.*|k8s\/.*)$/i,
  },
];

const LOCK_FILE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|[^/]+\.lock)$/i;
export const isLockFile = (path: string) => LOCK_FILE.test(path);
const TEST =
  /(^|\/)(tests?|specs?|__tests__|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|(Test|Tests|Spec)\.(java|kt|cs|scala|swift)$/;
const CODE =
  /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|kts|scala|cs|fs|rb|php|c|cc|cpp|h|hpp|swift|m|ex|exs|erl|clj|dart|lua|sh|sql)$/i;

const isOneOf = (patterns: readonly string[], path: string) =>
  patterns.some((pattern) => path === pattern || matchesGlob(path, pattern));

export const atMost = (level: RiskLevel, limit: RiskLevel) =>
  RISK_LEVELS.indexOf(level) <= RISK_LEVELS.indexOf(limit);

export function assessRisk(files: readonly ChangedFile[], rules: RiskRules = DEFAULT_RISK): Risk {
  const reasons: Risk["reasons"] = [];
  const add = (
    level: RiskLevel,
    text: string,
    found: readonly ChangedFile[],
    about: Pick<RiskReason, "overall"> = {},
  ) => {
    if (found.length === 0) return;
    reasons.push({ level, text, paths: found.map(({ path }) => path), ...about });
  };
  // A moved file counts as what it was, too.
  const matching = (test: (path: string) => boolean, among = files) =>
    among.filter(({ path, from }) => test(path) || (from !== undefined && test(from)));

  add(
    "high",
    "is critical in this project",
    matching((path) => isOneOf(rules.critical, path)),
  );
  add(
    "high",
    "changes the instructions of agents",
    matching((path) => INSTRUCTIONS.test(path) || isOneOf(rules.instructions, path)),
  );

  const harmless = (path: string) => isOneOf(rules.harmless, path);
  const relevant = files.filter(
    ({ path, from }) => !harmless(path) || (from !== undefined && !harmless(from)),
  );
  for (const { level, text, path: pattern } of BUILT_IN) {
    add(
      level,
      text,
      matching((path) => pattern.test(path), relevant),
    );
  }

  const isTest = ({ path }: ChangedFile) => TEST.test(path);
  const tests = relevant.filter(isTest);
  add(
    "medium",
    "takes tests away",
    tests.filter(({ added, deleted, removed }) => removed || deleted > added),
  );
  const code = relevant.filter((file) => CODE.test(file.path) && !isTest(file));
  if (tests.every(({ added }) => added === 0)) {
    add(
      "medium",
      "changes code, but no tests",
      code.filter(({ added, deleted }) => added + deleted > 0),
      { overall: true },
    );
  }
  const counted = relevant.filter((file) => !isTest(file) && !isLockFile(file.path));
  const lines = counted.reduce((sum, { added, deleted }) => sum + added + deleted, 0);
  if (lines > rules.maxLines)
    add("medium", `is large: ${lines} changed lines`, counted, { overall: true });

  reasons.sort((a, b) => RISK_LEVELS.indexOf(b.level) - RISK_LEVELS.indexOf(a.level));
  return { level: reasons[0]?.level ?? "low", reasons };
}
