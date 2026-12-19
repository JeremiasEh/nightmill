/**
 * How risky a change is. Fixed rules look at its diff alone. An agent may rate
 * it instead, as it understands what the change does; but some findings of the
 * rules count in any case, so that nothing in the change can talk them away.
 */
import { matchesGlob } from "node:path/posix";

/** From harmless to what somebody has to look at closely. */
export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** Up to which risk nightmill may approve a change by itself. Never high. */
export const AUTO_APPROVE = ["none", "low", "medium"] as const;
export type AutoApprove = (typeof AUTO_APPROVE)[number];
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export interface RiskRules {
  /** Paths or globs that are always of high risk in this project. */
  critical: string[];
  /** Labels of tickets, in lower case, and the least risk their changes have. */
  labels: Record<string, RiskLevel>;
  /** Paths or globs that do not count, such as documentation. */
  harmless: string[];
  /** More changed lines than this are of medium risk. */
  maxLines: number;
  /** If set, an agent rates each change. What is left out is as in the stage. */
  assess?: { agent?: string; model?: string; prompt?: string };
  /** Up to this risk, no human has to approve. */
  autoApprove: AutoApprove;
  /** Whether nightmill merges what passed its last gate by itself. */
  autoMerge: boolean;
  /** Whether it needs a passed check for that. Failed ones always stop it. */
  requireChecks: boolean;
  mergeMethod: MergeMethod;
  /** Paths or globs of what else instructs agents, besides the files that always do. */
  instructions: string[];
  /** Who decides about changes of high risk, in place of the gate's approvers. */
  approvers: string[];
}

/** For projects that say nothing about risk. It is shown, but changes no gate. */
export const DEFAULT_RISK: RiskRules = {
  critical: [],
  labels: {},
  harmless: ["docs/**", "**/*.md"],
  maxLines: 300,
  autoApprove: "none",
  autoMerge: false,
  requireChecks: true,
  mergeMethod: "merge",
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
  /** It counts whatever an agent says. */
  fixed?: true;
}

export interface Risk {
  level: RiskLevel;
  /** Why, the most serious first. */
  reasons: RiskReason[];
  /** What an agent said, if one rated the change. */
  rated?: { level: RiskLevel; summary: string };
}

/** They tell the next runs what to do, so they count even where Markdown is harmless. */
const INSTRUCTIONS =
  /(^|\/)(factory\.ya?ml|claude\.md|agents\.md)$|^\.(nightmill|claude)\/(?!tickets\/)/i;

const BUILT_IN: { level: RiskLevel; text: string; path: RegExp; fixed?: true }[] = [
  {
    level: "high",
    text: "changes the database's structure",
    path: /(^|\/)(migrations?|db\/migrate)\//i,
  },
  {
    level: "high",
    text: "changes what runs in CI",
    fixed: true,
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

/** `labels` are the ticket's, as its tracker has them. */
export function assessRisk(
  files: readonly ChangedFile[],
  rules: RiskRules = DEFAULT_RISK,
  labels: readonly string[] = [],
): Risk {
  const reasons: Risk["reasons"] = [];
  for (const label of new Set(labels.map((each) => each.toLowerCase()))) {
    const level = Object.hasOwn(rules.labels, label) ? rules.labels[label] : undefined;
    if (level !== undefined) {
      reasons.push({
        level,
        text: `is for a ticket labelled "${label}"`,
        paths: [],
        overall: true,
        fixed: true,
      });
    }
  }
  const add = (
    level: RiskLevel,
    text: string,
    found: readonly ChangedFile[],
    about: Pick<RiskReason, "overall" | "fixed"> = {},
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
    { fixed: true },
  );
  add(
    "high",
    "changes the instructions of agents",
    matching((path) => INSTRUCTIONS.test(path) || isOneOf(rules.instructions, path)),
    { fixed: true },
  );

  const harmless = (path: string) => isOneOf(rules.harmless, path);
  const relevant = files.filter(
    ({ path, from }) => !harmless(path) || (from !== undefined && !harmless(from)),
  );
  for (const { level, text, path: pattern, fixed } of BUILT_IN) {
    add(
      level,
      text,
      matching((path) => pattern.test(path), relevant),
      fixed && { fixed },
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

/** The risk once an agent has rated the change: its word counts, except where the rules are fixed. */
export function rateRisk({ reasons }: Risk, rated: NonNullable<Risk["rated"]>): Risk {
  const levels = [rated.level, ...reasons.filter(({ fixed }) => fixed).map(({ level }) => level)];
  const level = levels.reduce((highest, next) => (atMost(next, highest) ? highest : next));
  return { level, reasons, rated };
}
