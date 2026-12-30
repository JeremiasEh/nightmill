import type { Pool, PoolClient } from "pg";
import { audit } from "./audit.js";
import { RoleCatalog, type RoleRules, rolesFor } from "./roles.js";

/** In the audit log. */
export const SCIM_ACTOR = { name: "SCIM" };

/** A request the identity provider sent wrongly; `scimType` as RFC 7644 names them. */
export class ScimProblem extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

export interface ScimUser {
  id: string;
  externalId: string | null;
  userName: string;
  email: string;
  displayName: string;
  active: boolean;
  groups: { id: string; displayName: string }[];
  created: Date;
  lastModified: Date;
}

export interface ScimGroup {
  id: string;
  externalId: string | null;
  displayName: string;
  members: { id: string; userName: string }[];
  created: Date;
  lastModified: Date;
}

export interface UserInput {
  userName: string;
  email: string;
  displayName: string;
  active: boolean;
  externalId: string | null;
}

export interface GroupInput {
  displayName: string;
  externalId: string | null;
  /** User ids; undefined leaves them as they are. */
  members?: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unique = (error: unknown) => (error as { code?: string }).code === "23505";

/**
 * The users and groups an identity provider keeps here through SCIM, and the
 * roles they give: `login.oidc.roles`, with the SCIM groups as `group:`.
 * Accounts with a password are left to the command line.
 */
export class ScimDirectory {
  readonly #pool: Pool;
  readonly #rules: () => RoleRules | undefined;
  readonly #roles: RoleCatalog;

  constructor(
    pool: Pool,
    rules: () => RoleRules | undefined,
    roles: RoleCatalog = new RoleCatalog(),
  ) {
    this.#pool = pool;
    this.#rules = rules;
    this.#roles = roles;
  }

  async listUsers(filter: { field: string; value: string } | undefined): Promise<ScimUser[]> {
    const where =
      filter === undefined
        ? ""
        : filter.field === "username"
          ? "where lower(s.user_name) = lower($1)"
          : filter.field === "externalid"
            ? "where s.external_id = $1"
            : filter.field === "id"
              ? "where s.user_id::text = lower($1)"
              : "where lower(u.email) = lower($1)";
    return this.#users(where, filter === undefined ? [] : [filter.value]);
  }

  async getUser(id: string): Promise<ScimUser> {
    if (!UUID.test(id)) throw new ScimProblem(404, "no such user");
    const [user] = await this.#users("where s.user_id = $1", [id]);
    if (user === undefined) throw new ScimProblem(404, "no such user");
    return user;
  }

  /** Takes over an account of the same address that SCIM does not manage yet. */
  async createUser(input: UserInput): Promise<ScimUser> {
    const id = await this.#transaction(async (client) => {
      const existing = await client.query<{ id: string; managed: boolean }>(
        `select u.id, exists (select from scim_users s where s.user_id = u.id) as managed
         from users u where lower(u.email) = lower($1)`,
        [input.email],
      );
      const found = existing.rows[0];
      if (found?.managed)
        throw new ScimProblem(409, "a user with this address exists", "uniqueness");
      let userId = found?.id;
      if (userId === undefined) {
        const added = await client.query<{ id: string }>(
          "insert into users (email, display_name) values ($1, $2) returning id",
          [input.email, input.displayName],
        );
        userId = added.rows[0]?.id as string;
      } else if (!(await this.#hasPassword(client, userId))) {
        // An account with a password keeps its name and address: the command line has it.
        await client.query("update users set display_name = $2, updated_at = now() where id = $1", [
          userId,
          input.displayName,
        ]);
      }
      try {
        await client.query(
          `insert into scim_users (user_id, external_id, user_name, active) values ($1, $2, $3, $4)`,
          [userId, input.externalId, input.userName, input.active],
        );
      } catch (error) {
        if (unique(error))
          throw new ScimProblem(409, "a user with this userName exists", "uniqueness");
        throw error;
      }
      await audit(client, SCIM_ACTOR, { action: "scim.user_created", subject: input.email });
      await this.#applyRole(client, userId);
      return userId;
    });
    return this.getUser(id);
  }

  async replaceUser(id: string, input: UserInput): Promise<ScimUser> {
    await this.getUser(id);
    await this.#transaction(async (client) => {
      try {
        // Not the address someone signs in with by password: whoever has the SCIM token could take it.
        if (!(await this.#hasPassword(client, id))) {
          await client.query(
            "update users set email = $2, display_name = $3, updated_at = now() where id = $1",
            [id, input.email, input.displayName],
          );
        }
        await client.query(
          `update scim_users set external_id = $2, user_name = $3, active = $4, updated_at = now()
           where user_id = $1`,
          [id, input.externalId, input.userName, input.active],
        );
      } catch (error) {
        if (unique(error))
          throw new ScimProblem(409, "another user has this address or userName", "uniqueness");
        throw error;
      }
      await this.#applyRole(client, id);
    });
    return this.getUser(id);
  }

  /** Takes away all access, as the command line's `user remove` does; the user stays for the history. */
  async deleteUser(id: string): Promise<void> {
    const user = await this.getUser(id);
    await this.#transaction(async (client) => {
      await client.query("delete from scim_group_members where user_id = $1", [id]);
      await client.query("delete from scim_users where user_id = $1", [id]);
      if (!(await this.#hasPassword(client, id))) {
        await client.query("delete from sessions where user_id = $1", [id]);
        await client.query("delete from user_identities where user_id = $1", [id]);
        await client.query("delete from memberships where user_id = $1", [id]);
      }
      await audit(client, SCIM_ACTOR, { action: "scim.user_deleted", subject: user.email });
    });
  }

  async listGroups(filter: { field: string; value: string } | undefined): Promise<ScimGroup[]> {
    const where =
      filter === undefined
        ? ""
        : filter.field === "displayname"
          ? "where g.display_name = $1"
          : filter.field === "externalid"
            ? "where g.external_id = $1"
            : "where g.id::text = lower($1)";
    return this.#groups(where, filter === undefined ? [] : [filter.value]);
  }

  async getGroup(id: string): Promise<ScimGroup> {
    if (!UUID.test(id)) throw new ScimProblem(404, "no such group");
    const [group] = await this.#groups("where g.id = $1", [id]);
    if (group === undefined) throw new ScimProblem(404, "no such group");
    return group;
  }

  async createGroup(input: GroupInput): Promise<ScimGroup> {
    const id = await this.#transaction(async (client) => {
      let groupId: string;
      try {
        const added = await client.query<{ id: string }>(
          "insert into scim_groups (display_name, external_id) values ($1, $2) returning id",
          [input.displayName, input.externalId],
        );
        groupId = added.rows[0]?.id as string;
      } catch (error) {
        if (unique(error))
          throw new ScimProblem(409, "a group with this name exists", "uniqueness");
        throw error;
      }
      await audit(client, SCIM_ACTOR, { action: "scim.group_created", subject: input.displayName });
      await this.#setMembers(client, groupId, input.members ?? []);
      return groupId;
    });
    return this.getGroup(id);
  }

  async replaceGroup(id: string, input: GroupInput): Promise<ScimGroup> {
    await this.getGroup(id);
    await this.#transaction(async (client) => {
      const before = await this.#memberIds(client, id);
      try {
        await client.query(
          "update scim_groups set display_name = $2, external_id = $3, updated_at = now() where id = $1",
          [id, input.displayName, input.externalId],
        );
      } catch (error) {
        if (unique(error))
          throw new ScimProblem(409, "a group with this name exists", "uniqueness");
        throw error;
      }
      if (input.members !== undefined) await this.#setMembers(client, id, input.members);
      // A new name may give other roles.
      for (const userId of before) await this.#applyRole(client, userId);
    });
    return this.getGroup(id);
  }

  async deleteGroup(id: string): Promise<void> {
    const group = await this.getGroup(id);
    await this.#transaction(async (client) => {
      const members = await this.#memberIds(client, id);
      await client.query("delete from scim_groups where id = $1", [id]);
      for (const userId of members) await this.#applyRole(client, userId);
      await audit(client, SCIM_ACTOR, { action: "scim.group_deleted", subject: group.displayName });
    });
  }

  async #setMembers(client: PoolClient, groupId: string, wanted: string[]): Promise<void> {
    const ids = [...new Set(wanted.map((id) => id.toLowerCase()))];
    if (ids.some((id) => !UUID.test(id)))
      throw new ScimProblem(400, "a member is not a user's id", "invalidValue");
    const known = await client.query<{ id: string }>(
      "select user_id as id from scim_users where user_id = any($1::uuid[])",
      [ids],
    );
    if (known.rows.length !== ids.length) {
      throw new ScimProblem(400, "a member is not a user of SCIM", "invalidValue");
    }
    const before = await this.#memberIds(client, groupId);
    await client.query("delete from scim_group_members where group_id = $1", [groupId]);
    for (const userId of ids) {
      await client.query("insert into scim_group_members (group_id, user_id) values ($1, $2)", [
        groupId,
        userId,
      ]);
    }
    await client.query("update scim_groups set updated_at = now() where id = $1", [groupId]);
    for (const userId of new Set([...before, ...ids])) await this.#applyRole(client, userId);
  }

  async #memberIds(client: PoolClient, groupId: string): Promise<string[]> {
    const { rows } = await client.query<{ id: string }>(
      "select user_id as id from scim_group_members where group_id = $1",
      [groupId],
    );
    return rows.map(({ id }) => id);
  }

  async #hasPassword(client: PoolClient, userId: string): Promise<boolean> {
    const { rowCount } = await client.query("select from user_passwords where user_id = $1", [
      userId,
    ]);
    return (rowCount ?? 0) > 0;
  }

  /** Sets the role SCIM gives; an inactive user, or one without a role, loses all access at once. */
  async #applyRole(client: PoolClient, userId: string): Promise<void> {
    if (await this.#hasPassword(client, userId)) return;
    const { rows } = await client.query<{ email: string; active: boolean; groups: string[] }>(
      `select u.email, s.active,
         coalesce(array(select g.display_name from scim_group_members m
           join scim_groups g on g.id = m.group_id where m.user_id = u.id), '{}') as groups
       from users u join scim_users s on s.user_id = u.id where u.id = $1`,
      [userId],
    );
    const user = rows[0];
    if (user === undefined) return;
    const rules = this.#rules();
    const roles =
      user.active && rules !== undefined
        ? this.#roles.known(rolesFor(rules, { email: user.email, groups: user.groups }))
        : [];
    const role = roles.length === 0 ? undefined : roles.join(", ");
    const org = await client.query<{ id: string }>(
      "select id from organizations where slug = 'default'",
    );
    const orgId = org.rows[0]?.id;
    if (orgId === undefined) return;
    const removed = await client.query<{ role: string }>(
      "delete from memberships where org_id = $1 and user_id = $2 returning role",
      [orgId, userId],
    );
    for (const each of roles) {
      await client.query("insert into memberships (org_id, user_id, role) values ($1, $2, $3)", [
        orgId,
        userId,
        each,
      ]);
    }
    if (roles.length === 0) await client.query("delete from sessions where user_id = $1", [userId]);
    const before =
      removed.rows.length === 0
        ? undefined
        : removed.rows
            .map((row) => row.role)
            .sort()
            .join(", ");
    if (before !== role) {
      await audit(client, SCIM_ACTOR, {
        action:
          before === undefined
            ? "user.added"
            : role === undefined
              ? "user.removed"
              : "user.role_changed",
        subject: user.email,
        details: { role: role ?? null, ...(before === undefined ? {} : { before }) },
      });
    }
  }

  async #users(where: string, values: unknown[]): Promise<ScimUser[]> {
    const { rows } = await this.#pool.query<
      ScimUser & { groups: { id: string; displayName: string }[] | null }
    >(
      `select s.user_id as id, s.external_id as "externalId", s.user_name as "userName", u.email,
         u.display_name as "displayName", s.active, s.created_at as created,
         greatest(s.updated_at, u.updated_at) as "lastModified",
         (select json_agg(json_build_object('id', g.id, 'displayName', g.display_name) order by g.display_name)
          from scim_group_members m join scim_groups g on g.id = m.group_id where m.user_id = s.user_id) as groups
       from scim_users s join users u on u.id = s.user_id ${where}
       order by s.created_at, s.user_id`,
      values,
    );
    return rows.map((row) => ({ ...row, groups: row.groups ?? [] }));
  }

  async #groups(where: string, values: unknown[]): Promise<ScimGroup[]> {
    const { rows } = await this.#pool.query<
      ScimGroup & { members: { id: string; userName: string }[] | null }
    >(
      `select g.id, g.external_id as "externalId", g.display_name as "displayName",
         g.created_at as created, g.updated_at as "lastModified",
         (select json_agg(json_build_object('id', s.user_id, 'userName', s.user_name) order by s.user_name)
          from scim_group_members m join scim_users s on s.user_id = m.user_id where m.group_id = g.id) as members
       from scim_groups g ${where}
       order by g.created_at, g.id`,
      values,
    );
    return rows.map((row) => ({ ...row, members: row.members ?? [] }));
  }

  async #transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
}
