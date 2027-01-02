import type { FastifyInstance, RouteOptions } from "fastify";
import { z } from "zod";
import type { Role } from "./roles.js";

/** What the API reference says about a route, besides what Fastify knows. */
export interface RouteDoc {
  /** One line on what it does. */
  summary: string;
  /** More, where one line is not enough. */
  description?: string;
  /** The JSON it takes. */
  body?: z.ZodType;
  /** A body that is not JSON, or not nightmill's: what it is. */
  rawBody?: string;
  /** The query string it takes. */
  query?: z.ZodType;
  /** What it answers, by the types in `types.ts`, such as `{ projects: ProjectView[] }`. */
  answer?: string;
  /** The status of a good answer, when it is not 200. */
  status?: 201 | 202 | 204 | 303;
}

/** A route as Fastify registered it. */
export interface RegisteredRoute {
  method: string;
  url: string;
  public: boolean;
  role: Role | undefined;
  inProject: boolean;
  /** Administrators, or the project group's maintainers. */
  groupMaintainers: boolean;
}

/**
 * Collects the routes as they are registered, for the reference. Call it
 * before any route is added.
 */
export function collectRoutes(app: FastifyInstance): RegisteredRoute[] {
  const routes: RegisteredRoute[] = [];
  app.addHook("onRoute", (route: RouteOptions) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const config = (route.config ?? {}) as {
      public?: boolean;
      role?: Role;
      inProject?: boolean;
      groupMaintainers?: boolean;
    };
    for (const method of methods) {
      if (method === "HEAD" || !isDocumented(route.url)) continue;
      routes.push({
        method,
        url: route.url,
        public: config.public === true,
        role: config.role,
        inProject: config.inProject === true,
        groupMaintainers: config.groupMaintainers === true,
      });
    }
  });
  return routes;
}

/** The routes of nightmill's API; not SCIM's, which is a standard of its own. */
const isDocumented = (url: string) => url.startsWith("/api/v1/") && !url.includes("*");

export const routeKey = (route: { method: string; url: string }) => `${route.method} ${route.url}`;

/** `/tickets/:id` as OpenAPI writes it: `/tickets/{id}`. */
export const openApiPath = (url: string) => url.replace(/:(\w+)/g, "{$1}");

type JsonSchema = Record<string, unknown>;

/** The JSON Schema of what a route takes: of its input, before defaults and transforms. */
function schemaOf(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  delete json.$schema;
  return json;
}

const TAGS: Record<string, string> = {
  health: "Server",
  metrics: "Server",
  openapi: "Server",
  session: "Login",
  login: "Login",
  password: "Login",
  setup: "Setup",
  onboarding: "Setup",
  users: "People",
  tokens: "People",
  audit: "People",
  projects: "Projects",
  tasks: "Projects",
  costs: "Projects",
  quality: "Projects",
  prices: "Projects",
  tickets: "Tickets",
  runs: "Tickets",
  hooks: "Webhooks",
  settings: "Settings",
  secrets: "Settings",
  policies: "Policies",
};

const tagOf = (url: string) => TAGS[url.split("/")[3] ?? ""] ?? "Other";

/**
 * The OpenAPI 3.1 description of the routes: what each takes, which role it
 * needs, and whether an API token reaches it. Answers are named by their
 * types in `types.ts`, which has no schemas to derive them from.
 */
export function openApiOf({
  routes,
  docs,
  tokenRoutes,
  version,
  server,
  cookie,
}: {
  routes: readonly RegisteredRoute[];
  docs: Readonly<Record<string, RouteDoc>>;
  tokenRoutes: ReadonlySet<string>;
  version: string;
  server: string;
  /** The session cookie's name. */
  cookie: string;
}): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const route of [...routes].sort((a, b) => a.url.localeCompare(b.url))) {
    const doc = docs[routeKey(route)];
    const path = openApiPath(route.url);
    const byToken = tokenRoutes.has(routeKey(route));
    const parameters: JsonSchema[] = [...route.url.matchAll(/:(\w+)/g)].map(([, name]) => ({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    if (doc?.query !== undefined) {
      const query = schemaOf(doc.query);
      const required = new Set((query.required as string[] | undefined) ?? []);
      for (const [name, schema] of Object.entries(
        (query.properties ?? {}) as Record<string, JsonSchema>,
      )) {
        const { description, ...rest } = schema;
        parameters.push({
          name,
          in: "query",
          required: required.has(name),
          schema: rest,
          ...(description === undefined ? {} : { description }),
        });
      }
    }
    const who = route.public
      ? "Needs no login."
      : route.groupMaintainers
        ? "Needs the role admin, or maintaining the project group."
        : `Needs the role ${route.role ?? "viewer"}${route.inProject ? " in the project" : ""}${byToken ? "; an API token reaches it too" : ""}.`;
    const status = String(doc?.status ?? 200);
    const operation: JsonSchema = {
      operationId: operationIdOf(route),
      tags: [tagOf(route.url)],
      summary: doc?.summary ?? "",
      description: [doc?.description, who, doc?.answer && `Answers ${doc.answer}.`]
        .filter(Boolean)
        .join("\n\n"),
      "x-nightmill-role": route.public
        ? null
        : route.groupMaintainers
          ? "admin"
          : (route.role ?? "viewer"),
      "x-nightmill-token": byToken,
      security: route.public ? [] : byToken ? [{ session: [] }, { token: [] }] : [{ session: [] }],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(doc?.body !== undefined
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: schemaOf(doc.body) } },
            },
          }
        : doc?.rawBody !== undefined
          ? {
              requestBody: {
                required: true,
                description: doc.rawBody,
                content: { "*/*": { schema: {} } },
              },
            }
          : {}),
      responses: {
        [status]: {
          description: doc?.answer ?? (status === "204" ? "Done." : "OK"),
          ...(["200", "201", "202"].includes(status)
            ? { content: { "application/json": { schema: {} } } }
            : {}),
        },
        "4XX": {
          description: "Refused: `{ error }` says why.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    };
    paths[path] ??= {};
    (paths[path] as Record<string, JsonSchema>)[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "nightmill",
      version,
      description:
        "The HTTP API of nightmill's server: tickets, runs, gates, projects and their setup. Stable within v1 from nightmill 1.0: see Stability in docs/api.md.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
    },
    servers: [{ url: server }],
    tags: [...new Set(Object.values(TAGS)), "Other"].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        session: { type: "apiKey", in: "cookie", name: cookie, description: "After signing in." },
        token: {
          type: "http",
          scheme: "bearer",
          description: "An API token, `nmt_…`; it reaches only some routes.",
        },
      },
      schemas: {
        Error: {
          type: "object",
          properties: { error: { type: "string" } },
          required: ["error"],
        },
      },
    },
  };
}

/** `PUT /api/v1/users/:email/role` → `putUsersEmailRole`. */
function operationIdOf(route: RegisteredRoute): string {
  const words = route.url
    .slice("/api/v1/".length)
    .split(/[/:_-]+/)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() + word.slice(1));
  return route.method.toLowerCase() + words.join("");
}
