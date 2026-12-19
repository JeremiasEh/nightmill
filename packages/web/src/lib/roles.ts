import type { Role, SessionView } from "@nightmill/server/api";

/** The role in a project: a project's `roles` may give more than the account's own. */
export function roleIn(session: SessionView | null | undefined, project: string): Role | undefined {
  if (session == null) return undefined;
  return session.projectRoles?.[project] ?? session.role;
}
