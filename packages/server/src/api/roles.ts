/** What an account may do, from least to most. Each role may do what the ones before it may. */
export const ROLES = ["viewer", "reviewer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const isRole = (value: string): value is Role =>
  (ROLES as readonly string[]).includes(value);

export const includesRole = (role: Role, needed: Role) =>
  ROLES.indexOf(role) >= ROLES.indexOf(needed);

/** The strongest of several roles; names nightmill does not know give nothing. */
export const strongest = (roles: readonly string[]): Role | undefined =>
  ROLES.findLast((role) => roles.includes(role));

/** Who gets a role: `group:<name>`, `user:<e-mail address>` or `everyone`. */
export type RoleRules = Readonly<Partial<Record<Role, readonly string[] | undefined>>>;

export function roleFor(
  rules: RoleRules,
  { email, groups }: { email: string; groups: readonly string[] },
): Role | undefined {
  const matches = (rule: string) =>
    rule === "everyone" ||
    rule.toLowerCase() === `user:${email.toLowerCase()}` ||
    (rule.startsWith("group:") && groups.includes(rule.slice("group:".length)));
  return ROLES.findLast((role) => rules[role]?.some(matches));
}
