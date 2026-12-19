import { createHash, timingSafeEqual } from "node:crypto";
import type { Logger, Secret } from "@nightmill/sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  type GroupInput,
  type ScimDirectory,
  type ScimGroup,
  ScimProblem,
  type ScimUser,
  type UserInput,
} from "./scim-directory.js";

const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const BASE = "/scim/v2";
const MAX_COUNT = 200;
const MIN_TOKEN = 32;

export interface ScimOptions {
  directory: ScimDirectory;
  /** The bearer token the identity provider sends; undefined while SCIM is not set up. */
  token: () => Promise<Secret | undefined>;
  /** Where nightmill is reached, for `meta.location`. */
  publicUrl: URL;
  logger: Logger;
}

type Json = Record<string, unknown>;

const digest = (text: string) => createHash("sha256").update(text).digest();
const objectOf = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown) => (typeof value === "string" ? value.trim() : undefined);
/** Entra ID sends booleans as strings, such as "False". */
const bool = (value: unknown): boolean | undefined => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value))
    return value.toLowerCase() === "true";
  return undefined;
};
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** `<attribute> eq "<value>"`: all a provider needs to find what it made. */
export function parseFilter(
  filter: unknown,
  allowed: readonly string[],
): { field: string; value: string } | undefined {
  if (filter === undefined || filter === "") return undefined;
  const match = /^\s*([A-Za-z][\w.]*)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(filter));
  const field = match?.[1]?.toLowerCase().replace(/\.value$/, "");
  if (match === null || field === undefined || !allowed.includes(field)) {
    throw new ScimProblem(400, `filters on ${allowed.join(", ")} with eq only`, "invalidFilter");
  }
  return { field, value: (match[2] as string).replace(/\\(.)/g, "$1") };
}

/** What a user resource says, in the form nightmill keeps. */
interface UserFields {
  userName?: string | undefined;
  email?: string | undefined;
  displayName?: string | undefined;
  givenName?: string | undefined;
  familyName?: string | undefined;
  formatted?: string | undefined;
  active?: boolean | undefined;
  externalId?: string | null | undefined;
}

function fieldsOf(resource: Json): UserFields {
  const name = objectOf(resource.name);
  const emails = Array.isArray(resource.emails) ? resource.emails.map(objectOf) : [];
  const email = text((emails.find((each) => bool(each.primary) === true) ?? emails[0])?.value);
  const fields: UserFields = {};
  const set = <K extends keyof UserFields>(key: K, value: UserFields[K] | undefined) => {
    if (value !== undefined) fields[key] = value;
  };
  set("userName", text(resource.userName));
  set("email", email);
  set("displayName", text(resource.displayName));
  set("givenName", text(name.givenName));
  set("familyName", text(name.familyName));
  set("formatted", text(name.formatted));
  set("active", bool(resource.active));
  if ("externalId" in resource) fields.externalId = text(resource.externalId) ?? null;
  return fields;
}

function inputOf(fields: UserFields): UserInput {
  const userName = fields.userName;
  if (!userName) throw new ScimProblem(400, "userName is required", "invalidValue");
  const email = fields.email ?? (EMAIL.test(userName) ? userName : undefined);
  if (email === undefined || !EMAIL.test(email) || email.length > 320) {
    throw new ScimProblem(
      400,
      "nightmill needs an e-mail address: in emails, or as userName",
      "invalidValue",
    );
  }
  const named = [fields.givenName, fields.familyName].filter(Boolean).join(" ");
  const displayName = (fields.displayName || fields.formatted || named || email).slice(0, 200);
  return {
    userName: userName.slice(0, 320),
    email,
    displayName,
    active: fields.active ?? true,
    externalId: fields.externalId ?? null,
  };
}

/** Applies a PatchOp to what a user has. */
function patchUser(user: ScimUser, body: Json): UserInput {
  const fields: UserFields = {
    userName: user.userName,
    email: user.email,
    displayName: user.displayName,
    active: user.active,
    externalId: user.externalId,
  };
  for (const operation of operationsOf(body)) {
    const op = operation.op;
    const path = operation.path?.toLowerCase();
    if (path === undefined) {
      if (op === "remove") throw new ScimProblem(400, "remove needs a path", "noTarget");
      // Some providers send dotted names as keys, such as `name.givenName`.
      const value = objectOf(operation.value);
      const expanded: Json = { ...value, name: { ...objectOf(value.name) } };
      for (const [key, item] of Object.entries(value)) {
        if (key.toLowerCase().startsWith("name.")) (expanded.name as Json)[key.slice(5)] = item;
      }
      Object.assign(fields, fieldsOf(expanded));
      continue;
    }
    const value = op === "remove" ? undefined : operation.value;
    if (path === "active") fields.active = bool(value) ?? fields.active;
    else if (path === "username") fields.userName = text(value) ?? fields.userName;
    else if (path === "displayname") fields.displayName = text(value) ?? "";
    else if (path === "externalid") fields.externalId = text(value) ?? null;
    else if (path === "name.givenname") fields.givenName = text(value) ?? "";
    else if (path === "name.familyname") fields.familyName = text(value) ?? "";
    else if (path === "name.formatted") fields.formatted = text(value) ?? "";
    else if (path.startsWith("emails")) {
      const email = Array.isArray(value) ? fieldsOf({ emails: value }).email : text(value);
      if (email !== undefined) fields.email = email;
    }
    // Other attributes, such as titles or addresses, nightmill does not keep.
  }
  return inputOf(fields);
}

function operationsOf(body: Json): { op: string; path?: string; value?: unknown }[] {
  const schemas = Array.isArray(body.schemas) ? body.schemas : [];
  if (!schemas.includes(PATCH) || !Array.isArray(body.Operations)) {
    throw new ScimProblem(400, "not a PatchOp", "invalidSyntax");
  }
  return body.Operations.map((each) => {
    const operation = objectOf(each);
    const op = text(operation.op)?.toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") {
      throw new ScimProblem(400, "op must be add, replace or remove", "invalidSyntax");
    }
    const path = text(operation.path);
    return { op, ...(path ? { path } : {}), value: operation.value };
  });
}

const memberIds = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).flatMap((member) => text(objectOf(member).value) ?? []);

export async function registerScim(app: FastifyInstance, options: ScimOptions): Promise<void> {
  const { directory, logger } = options;
  const location = (kind: "Users" | "Groups", id: string) =>
    new URL(`${BASE}/${kind}/${id}`, options.publicUrl).toString();
  const userView = (user: ScimUser) => ({
    schemas: [USER],
    id: user.id,
    ...(user.externalId === null ? {} : { externalId: user.externalId }),
    userName: user.userName,
    name: { formatted: user.displayName },
    displayName: user.displayName,
    emails: [{ value: user.email, type: "work", primary: true }],
    active: user.active,
    groups: user.groups.map((group) => ({
      value: group.id,
      display: group.displayName,
      $ref: location("Groups", group.id),
    })),
    meta: {
      resourceType: "User",
      created: user.created,
      lastModified: user.lastModified,
      location: location("Users", user.id),
    },
  });
  const groupView = (group: ScimGroup) => ({
    schemas: [GROUP],
    id: group.id,
    ...(group.externalId === null ? {} : { externalId: group.externalId }),
    displayName: group.displayName,
    members: group.members.map((member) => ({
      value: member.id,
      display: member.userName,
      $ref: location("Users", member.id),
    })),
    meta: {
      resourceType: "Group",
      created: group.created,
      lastModified: group.lastModified,
      location: location("Groups", group.id),
    },
  });
  const page = <T>(request: FastifyRequest, items: T[], view: (item: T) => Json) => {
    const query = objectOf(request.query);
    const startIndex = Math.max(1, Number.parseInt(String(query.startIndex ?? "1"), 10) || 1);
    const count = Math.min(
      MAX_COUNT,
      Math.max(0, Number.parseInt(String(query.count ?? "100"), 10) || 0),
    );
    const shown = items.slice(startIndex - 1, startIndex - 1 + count);
    return {
      schemas: [LIST],
      totalResults: items.length,
      startIndex,
      itemsPerPage: shown.length,
      Resources: shown.map(view),
    };
  };

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      ["application/scim+json", "application/json"],
      { parseAs: "string", bodyLimit: 1024 * 1024 },
      (_request, body, done) => {
        try {
          done(null, body === "" ? {} : JSON.parse(String(body)));
        } catch {
          done(new ScimProblem(400, "the body is not JSON", "invalidSyntax"));
        }
      },
    );
    scope.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
      const status = error instanceof ScimProblem ? error.status : (error.statusCode ?? 500);
      if (status >= 500) {
        logger.error("a SCIM request failed", {
          method: request.method,
          route: request.routeOptions.url,
          reason: error.message,
        });
      }
      return reply
        .code(status)
        .type("application/scim+json")
        .send({
          schemas: [ERROR],
          status: String(status),
          detail: status >= 500 ? "internal error" : error.message,
          ...(error instanceof ScimProblem && error.scimType ? { scimType: error.scimType } : {}),
        });
    });
    scope.addHook("onRequest", async (request) => {
      const expected = await options.token().catch(() => undefined);
      const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
      if (expected === undefined)
        throw new ScimProblem(401, "SCIM is not set up: there is no scim_token");
      // It can make administrators: a guessable one would be a way in.
      if (expected.reveal().length < MIN_TOKEN) {
        throw new ScimProblem(
          401,
          `SCIM is not set up: scim_token needs ${MIN_TOKEN} characters or more`,
        );
      }
      if (given === undefined || !timingSafeEqual(digest(given), digest(expected.reveal()))) {
        throw new ScimProblem(401, "the SCIM token is not valid");
      }
    });
    scope.addHook("onSend", async (_request, reply, payload) => {
      if (reply.getHeader("content-type")?.toString().startsWith("application/json")) {
        reply.type("application/scim+json");
      }
      return payload;
    });
    const route = { config: { public: true } } as const;
    const json = (reply: FastifyReply, status: number, body: unknown) =>
      reply.code(status).type("application/scim+json").send(body);
    const id = (request: FastifyRequest) => String(objectOf(request.params).id ?? "");

    scope.get(`${BASE}/ServiceProviderConfig`, route, async () => ({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        { type: "oauthbearertoken", name: "Bearer token", description: "The secret scim_token" },
      ],
    }));

    scope.get(`${BASE}/Users`, route, async (request) => {
      const filter = parseFilter(objectOf(request.query).filter, [
        "username",
        "externalid",
        "id",
        "emails",
      ]);
      return page(request, await directory.listUsers(filter), userView);
    });
    scope.get(`${BASE}/Users/:id`, route, async (request) =>
      userView(await directory.getUser(id(request))),
    );
    scope.post(`${BASE}/Users`, route, async (request, reply) =>
      json(
        reply,
        201,
        userView(await directory.createUser(inputOf(fieldsOf(objectOf(request.body))))),
      ),
    );
    scope.put(`${BASE}/Users/:id`, route, async (request) =>
      userView(await directory.replaceUser(id(request), inputOf(fieldsOf(objectOf(request.body))))),
    );
    scope.patch(`${BASE}/Users/:id`, route, async (request) => {
      const user = await directory.getUser(id(request));
      return userView(
        await directory.replaceUser(user.id, patchUser(user, objectOf(request.body))),
      );
    });
    scope.delete(`${BASE}/Users/:id`, route, async (request, reply) => {
      await directory.deleteUser(id(request));
      return reply.code(204).send();
    });

    const groupInput = (body: Json, members: boolean): GroupInput => {
      const displayName = text(body.displayName);
      if (!displayName || displayName.length > 255)
        throw new ScimProblem(400, "displayName is required", "invalidValue");
      return {
        displayName,
        externalId: text(body.externalId) ?? null,
        ...(members || "members" in body ? { members: memberIds(body.members ?? []) } : {}),
      };
    };
    scope.get(`${BASE}/Groups`, route, async (request) => {
      const filter = parseFilter(objectOf(request.query).filter, [
        "displayname",
        "externalid",
        "id",
      ]);
      return page(request, await directory.listGroups(filter), groupView);
    });
    scope.get(`${BASE}/Groups/:id`, route, async (request) =>
      groupView(await directory.getGroup(id(request))),
    );
    scope.post(`${BASE}/Groups`, route, async (request, reply) =>
      json(
        reply,
        201,
        groupView(await directory.createGroup(groupInput(objectOf(request.body), true))),
      ),
    );
    scope.put(`${BASE}/Groups/:id`, route, async (request) =>
      groupView(
        await directory.replaceGroup(id(request), groupInput(objectOf(request.body), true)),
      ),
    );
    scope.patch(`${BASE}/Groups/:id`, route, async (request, reply) => {
      const group = await directory.getGroup(id(request));
      let displayName = group.displayName;
      let externalId = group.externalId;
      let members = new Set(group.members.map((member) => member.id));
      let replaced = false;
      for (const { op, path, value } of operationsOf(objectOf(request.body))) {
        const lower = path?.toLowerCase();
        if (lower === undefined) {
          const object = objectOf(value);
          if (text(object.displayName)) displayName = text(object.displayName) as string;
          if ("externalId" in object) externalId = text(object.externalId) ?? null;
          if ("members" in object) {
            if (op === "replace") members = new Set();
            for (const member of memberIds(object.members)) members.add(member);
            replaced = true;
          }
        } else if (lower === "displayname") {
          displayName = text(value) ?? displayName;
        } else if (lower === "externalid") {
          externalId = op === "remove" ? null : (text(value) ?? null);
        } else if (lower === "members") {
          if (op === "replace") members = new Set();
          if (op === "remove") {
            if (value === undefined) members = new Set();
            for (const member of memberIds(value)) members.delete(member);
          } else {
            for (const member of memberIds(value)) members.add(member);
          }
          replaced = true;
        } else {
          // `members[value eq "<id>"]`, as Entra ID removes one member.
          const one = /^members\[value eq "([^"]+)"\]$/i.exec(path as string)?.[1];
          if (one === undefined || op !== "remove") {
            throw new ScimProblem(400, `cannot change ${path}`, "invalidPath");
          }
          members.delete(one);
          replaced = true;
        }
      }
      const changedName = displayName !== group.displayName || externalId !== group.externalId;
      if (changedName || replaced) {
        await directory.replaceGroup(group.id, {
          displayName,
          externalId,
          ...(replaced ? { members: [...members] } : {}),
        });
      }
      return json(reply, 200, groupView(await directory.getGroup(group.id)));
    });
    scope.delete(`${BASE}/Groups/:id`, route, async (request, reply) => {
      await directory.deleteGroup(id(request));
      return reply.code(204).send();
    });
  });
}
