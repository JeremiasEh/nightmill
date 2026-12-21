import { GATE_KINDS, type GateKind } from "@nightmill/core";

/**
 * What an account may reach, from least to most. Each may do what the ones
 * before it may. Every role gives one of them, and these names are roles too.
 */
export const ROLES = ["viewer", "reviewer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const isRole = (value: string): value is Role =>
  (ROLES as readonly string[]).includes(value);

export const includesRole = (role: Role, needed: Role) =>
  ROLES.indexOf(role) >= ROLES.indexOf(needed);

/** A role as people know it in a company, such as Product owner. */
export interface RoleDefinition {
  title: string;
  description?: string | undefined;
  /** What it may reach: `reviewer` to decide gates and answer agents, `admin` for everything. */
  access: Role;
  /** The kinds of gates it decides. */
  gates: readonly GateKind[];
  /** Whether it answers what agents ask, also at stages whose gates it does not decide. */
  answers: boolean;
}

/** The names of roles: lowercase, digits and dashes, such as `product-owner`. */
export const ROLE_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * Roles nightmill always has, as they were before company roles: `viewer`
 * looks, `reviewer` decides every gate, `admin` changes everything. They
 * cannot be changed, so that what they give stays what it was.
 */
export const BUILT_IN_ROLES: Readonly<Record<Role, RoleDefinition>> = {
  viewer: {
    title: "Viewer",
    description: "Looks at everything, decides nothing.",
    access: "viewer",
    gates: [],
    answers: false,
  },
  reviewer: {
    title: "Reviewer",
    description: "Decides every gate and answers the agents.",
    access: "reviewer",
    gates: GATE_KINDS,
    answers: true,
  },
  admin: {
    title: "Admin",
    description: "Decides every gate, and changes people, settings and setup.",
    access: "admin",
    gates: GATE_KINDS,
    answers: true,
  },
};

/** The company roles nightmill starts with, until `roles` in the settings says others. */
export const DEFAULT_ROLES: Readonly<Record<string, RoleDefinition>> = {
  stakeholder: {
    title: "Stakeholder",
    description: "Follows the work and its costs; decides nothing.",
    access: "viewer",
    gates: [],
    answers: false,
  },
  "product-owner": {
    title: "Product owner",
    description:
      "Approves stories and requirements and verifies the result, and answers the agents; never code or a merge.",
    access: "reviewer",
    gates: ["requirements", "verification"],
    answers: true,
  },
  developer: {
    title: "Developer",
    description: "Reviews and approves code, which merges it.",
    access: "reviewer",
    gates: ["code"],
    answers: true,
  },
  architect: {
    title: "Architect",
    description: "Approves changes to the architecture, and code.",
    access: "reviewer",
    gates: ["architecture", "code"],
    answers: true,
  },
  operations: {
    title: "Operations",
    description: "Approves deployments.",
    access: "reviewer",
    gates: ["deploy"],
    answers: false,
  },
};

/** What someone may do with all of their roles together. */
export interface Permissions {
  /** Undefined: no role nightmill knows, so no access. */
  access: Role | undefined;
  gates: ReadonlySet<GateKind>;
  answers: boolean;
}

const NONE: Permissions = { access: undefined, gates: new Set(), answers: false };

/**
 * The roles of an instance: the built-in ones, and the company roles of the
 * settings or, without any there, the defaults. A name it does not know gives
 * nothing, such as that of a role that was removed.
 */
export class RoleCatalog {
  readonly roles: Readonly<Record<string, RoleDefinition>>;

  constructor(company?: Readonly<Record<string, RoleDefinition>>) {
    this.roles = { ...(company ?? DEFAULT_ROLES), ...BUILT_IN_ROLES };
  }

  has(name: string): boolean {
    return Object.hasOwn(this.roles, name);
  }

  /** Those it knows, in order. */
  known(names: readonly string[]): string[] {
    return [...new Set(names.filter((name) => this.has(name)))].sort();
  }

  /** All of the roles together: the most access, and every gate any of them decides. */
  permissionsOf(names: readonly string[]): Permissions {
    const roles = this.known(names).map((name) => this.roles[name] as RoleDefinition);
    if (roles.length === 0) return NONE;
    return {
      access: ROLES.findLast((access) => roles.some((role) => role.access === access)),
      gates: new Set(roles.flatMap((role) => role.gates)),
      answers: roles.some((role) => role.answers),
    };
  }

  accessOf(names: readonly string[]): Role | undefined {
    return this.permissionsOf(names).access;
  }

  /** The names of the roles that may change everything. */
  adminRoles(): string[] {
    return Object.keys(this.roles).filter((name) => this.roles[name]?.access === "admin");
  }
}

/** What someone has in every organization at once: the least of each. */
export function weakest(all: readonly Permissions[]): Permissions {
  if (all.length === 0) return NONE;
  const access = ROLES.find((candidate) => all.some((each) => each.access === candidate));
  if (access === undefined || all.some((each) => each.access === undefined)) return NONE;
  return {
    access,
    gates: new Set(
      [...(all[0]?.gates ?? [])].filter((kind) => all.every((each) => each.gates.has(kind))),
    ),
    answers: all.every((each) => each.answers),
  };
}

/** Who gets a role, by its name: `group:<name>`, `user:<e-mail address>` or `everyone`. */
export type RoleRules = Readonly<Record<string, readonly string[] | undefined>>;

/** The roles the rules give someone, by name; their names are not checked here. */
export function rolesFor(
  rules: RoleRules,
  { email, groups }: { email: string; groups: readonly string[] },
): string[] {
  const matches = (rule: string) =>
    rule === "everyone" ||
    rule.toLowerCase() === `user:${email.toLowerCase()}` ||
    (rule.startsWith("group:") && groups.includes(rule.slice("group:".length)));
  return Object.keys(rules)
    .filter((name) => rules[name]?.some(matches))
    .sort();
}

/** Two sets of permissions at once: the most access, and the gates of both. */
export function together(one: Permissions, other: Permissions): Permissions {
  if (one.access === undefined) return other;
  if (other.access === undefined) return one;
  return {
    access: includesRole(one.access, other.access) ? one.access : other.access,
    gates: new Set([...one.gates, ...other.gates]),
    answers: one.answers || other.answers,
  };
}
