/**
 * Rules for a project's architecture model: relations it must not have, such
 * as `shop.web -> shop.db` because the web goes through the API. Checked by
 * nightmill on the review page, and given to verification stages.
 */

/** `kind:<kind>`, `#<tag>`, or an element's name with `*` for one part and `**` for any. */
export const SELECTOR = /^(kind:[A-Za-z][\w-]*|#[\w-]+|(\*\*|[\w*-]+)(\.(\*\*|[\w*-]+))*)$/;

export interface ArchitectureRule {
  /** As written, such as `*.web -> kind:database`. */
  deny: string;
  source: string;
  target: string;
  because: string;
}

/** What a rule looks at of an element. */
export interface RuleElement {
  id: string;
  kind: string;
  tags: readonly string[];
}

export interface RuleRelation {
  /** As the review page names it: `source -> target`. */
  id: string;
  source: string;
  target: string;
  title: string | null;
}

export interface RuleBreach {
  rule: string;
  because: string;
  relation: string;
  title: string | null;
}

/** Splits `a -> b` into its two selectors; undefined if it is not one. */
export function parseRule(deny: string): { source: string; target: string } | undefined {
  const match = /^\s*(\S+)\s*->\s*(\S+)\s*$/.exec(deny);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  if (!SELECTOR.test(match[1]) || !SELECTOR.test(match[2])) return undefined;
  return { source: match[1], target: match[2] };
}

function segment(pattern: string, part: string): boolean {
  const regex = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^.]*");
  return new RegExp(`^${regex}$`).test(part);
}

function parts(pattern: readonly string[], name: readonly string[], i = 0, j = 0): boolean {
  if (i === pattern.length) return j === name.length;
  if (pattern[i] === "**") {
    for (let k = j; k <= name.length; k++) if (parts(pattern, name, i + 1, k)) return true;
    return false;
  }
  if (j === name.length) return false;
  return segment(pattern[i] as string, name[j] as string) && parts(pattern, name, i + 1, j + 1);
}

/** Whether a selector picks an element. */
export function selects(selector: string, element: RuleElement): boolean {
  if (selector.startsWith("kind:")) return element.kind === selector.slice(5);
  if (selector.startsWith("#")) return element.tags.includes(selector.slice(1));
  return parts(selector.split("."), element.id.split("."));
}

/** The relations of a model that its rules forbid, rule by rule. */
export function ruleBreaches(
  rules: readonly ArchitectureRule[],
  model: { elements: readonly RuleElement[]; relations: readonly RuleRelation[] },
): RuleBreach[] {
  const byId = new Map(model.elements.map((element) => [element.id, element]));
  return rules.flatMap((rule) =>
    model.relations.flatMap((relation) => {
      const [source, target] = [byId.get(relation.source), byId.get(relation.target)];
      if (source === undefined || target === undefined) return [];
      if (!selects(rule.source, source) || !selects(rule.target, target)) return [];
      return [
        { rule: rule.deny, because: rule.because, relation: relation.id, title: relation.title },
      ];
    }),
  );
}
