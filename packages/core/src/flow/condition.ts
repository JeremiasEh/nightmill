/**
 * Conditions on a stage: whether it runs (`when`). They are data, not code:
 * easy to show, to check, and unable to run anything. Every field of one
 * condition has to hold; `any`, `all` and `not` combine conditions.
 *
 * A fact that is not known, such as the changed files of a change too large to
 * list, makes a condition unknown rather than false, and a stage whose
 * condition is unknown runs: a guard leaves a stage out only when it is sure.
 */
import { matchesGlob } from "node:path/posix";
import { atMost, type Risk, type RiskLevel } from "../factory/risk.js";

export interface Condition {
  /** Some changed file matches one of these paths or globs. */
  paths?: string[] | undefined;
  /** The ticket has one of these labels; case does not matter. */
  labels?: string[] | undefined;
  /** The rated risk of the change is within these bounds. */
  risk?: { atLeast?: RiskLevel | undefined; atMost?: RiskLevel | undefined } | undefined;
  any?: Condition[] | undefined;
  all?: Condition[] | undefined;
  not?: Condition | undefined;
}

/** What conditions look at. */
export interface Facts {
  /** The files the ticket changed; undefined if there are too many to know them. */
  paths: readonly string[] | undefined;
  labels: readonly string[];
  risk: Risk | undefined;
}

/** `true`, `false`, or `undefined` if it depends on a fact that is not known. */
export type Truth = boolean | undefined;

const and = (values: Truth[]): Truth =>
  values.includes(false) ? false : values.includes(undefined) ? undefined : true;
const or = (values: Truth[]): Truth =>
  values.includes(true) ? true : values.includes(undefined) ? undefined : false;

/** Whether `condition` holds for `facts`. */
export function holds(condition: Condition, facts: Facts): Truth {
  const parts: Truth[] = [];
  if (condition.paths !== undefined) {
    const { paths } = facts;
    const patterns = condition.paths;
    parts.push(
      paths === undefined
        ? undefined
        : paths.some((path) =>
            patterns.some((pattern) => path === pattern || matchesGlob(path, pattern)),
          ),
    );
  }
  if (condition.labels !== undefined) {
    const has = new Set(facts.labels.map((label) => label.toLowerCase()));
    parts.push(condition.labels.some((label) => has.has(label.toLowerCase())));
  }
  if (condition.risk !== undefined) {
    const { risk } = facts;
    const { atLeast, atMost: upTo } = condition.risk;
    parts.push(
      risk === undefined
        ? undefined
        : (atLeast === undefined || atMost(atLeast, risk.level)) &&
            (upTo === undefined || atMost(risk.level, upTo)),
    );
  }
  if (condition.any !== undefined) parts.push(or(condition.any.map((each) => holds(each, facts))));
  if (condition.all !== undefined) parts.push(and(condition.all.map((each) => holds(each, facts))));
  if (condition.not !== undefined) {
    const inner = holds(condition.not, facts);
    parts.push(inner === undefined ? undefined : !inner);
  }
  return and(parts);
}

/** Whether `condition` looks at the rated risk, anywhere in it. */
/** Whether a condition looks at what a ticket changed, or its risk: not known when it starts. */
export function looksAtChange(condition: Condition): boolean {
  return (
    condition.paths !== undefined ||
    condition.risk !== undefined ||
    (condition.any ?? []).some(looksAtChange) ||
    (condition.all ?? []).some(looksAtChange) ||
    (condition.not !== undefined && looksAtChange(condition.not))
  );
}

export function looksAtRisk(condition: Condition): boolean {
  return (
    condition.risk !== undefined ||
    (condition.any ?? []).some(looksAtRisk) ||
    (condition.all ?? []).some(looksAtRisk) ||
    (condition.not !== undefined && looksAtRisk(condition.not))
  );
}
