import cookie from "@fastify/cookie";
import {
  type FactoryConfig,
  TICKET_STATUSES,
  type TicketEvent,
  type TicketState,
} from "@nightmill/core";
import type { Logger } from "@nightmill/sdk";
import fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { TicketStore } from "../engine/store.js";
import { BUDGET_PERIODS, type Budget } from "../factory/budget.js";
import { resolveApprovers } from "../factory/resolve.js";
import type { RunLogs } from "../factory/run-logs.js";
import { type Account, AccountError, type Accounts, BusyError } from "./accounts.js";
import { type Pages, servePages } from "./pages.js";
import {
  type AgentOf,
  type ProjectTask,
  readCosts,
  readProjects,
  readRunLog,
  readTasks,
  readTicket,
  readTickets,
} from "./reads.js";
import type { SessionView } from "./types.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Answers without a login. Everything else needs one. */
    public?: boolean;
  }
  interface FastifyRequest {
    account: Account | null;
  }
}

export interface ApiOptions {
  pool: Pool;
  store: TicketStore;
  accounts: Accounts;
  logs: RunLogs;
  agent: AgentOf;
  /** The logins behind `role:` and `group:`, as in `nightmill.yaml`. */
  approvers: Readonly<Record<string, readonly string[]>>;
  /** Whether a project is still in `nightmill.yaml`. */
  isConfigured: (slug: string) => boolean;
  /** A project's budget in `nightmill.yaml`, if it has one. */
  budgetOf: (slug: string) => Budget | undefined;
  /** The tasks of all configured projects. */
  tasks: () => Promise<ProjectTask[]>;
  /** The built web interface; without it there is only the API. */
  pages?: Pages | undefined;
  /** The address people open in their browser. */
  publicUrl: string;
  logger: Logger;
}

class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const Id = z.object({ id: z.uuid() });
/** Spaces around a password come from copying it, and are never part of one. */
const Password = z.string().trim().min(1).max(200);
const Login = z.strictObject({ email: z.string().trim().min(1).max(320), password: Password });
const PasswordChange = z.strictObject({ current: Password, password: Password });
const TicketQuery = z.strictObject({
  project: z.string().optional(),
  /** Comma-separated, or `all`. */
  status: z
    .string()
    .default("open,running,waiting")
    .transform((value) => (value === "all" ? [...TICKET_STATUSES] : value.split(",")))
    .pipe(z.array(z.enum(TICKET_STATUSES))),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const CostQuery = z.strictObject({ period: z.enum([...BUDGET_PERIODS, "all"]).default("month") });
const TaskParams = z.object({ slug: z.string(), name: z.string() });
const LogQuery = z.strictObject({ after: z.coerce.number().int().min(0).default(0) });
/** Names the run it is about: what is decided must be what the human has seen. */
const Decision = z
  .strictObject({
    stage: z.string().min(1),
    attempt: z.int().min(0),
    decision: z.enum(["approved", "rejected"]),
    comment: z.string().trim().max(20_000).default(""),
  })
  .refine((body) => body.decision === "approved" || body.comment !== "", {
    path: ["comment"],
    message: "say what should change",
  });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) =>
    issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`,
  );
  throw new ApiError(400, problems.join("; "));
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseUrl(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

/**
 * The API of the web interface, under `/api/v1`. It is closed by default:
 * a route needs a login unless it is marked `public`.
 */
export async function createApi(options: ApiOptions): Promise<FastifyInstance> {
  const { pool, store, accounts, logs, agent, logger } = options;
  const publicUrl = new URL(options.publicUrl);
  const secure = publicUrl.protocol === "https:";
  // Browsers accept `__Host-` cookies only over HTTPS and from this very host.
  const cookieName = secure ? "__Host-nightmill" : "nightmill";
  const cookieOptions = { path: "/", httpOnly: true, sameSite: "strict", secure } as const;

  const app = fastify({ logger: false, bodyLimit: 64 * 1024 });
  await app.register(cookie);
  app.removeContentTypeParser("text/plain"); // JSON only
  app.decorateRequest("account", null);

  /**
   * Keeps other websites in the user's browser out, also those that point
   * their own name at this server (DNS rebinding): the request must be meant
   * for nightmill's address, and changes must come from its own pages.
   */
  const checkOrigin = (request: FastifyRequest) => {
    const host = parseUrl(`http://${request.headers.host}`);
    const local = host !== undefined && LOOPBACK.has(host.hostname);
    if (!local && request.headers.host !== publicUrl.host) {
      throw new ApiError(421, "wrong address: set `http.publicUrl` to the one you use");
    }
    const { origin } = request.headers;
    if (origin === undefined || request.method === "GET" || request.method === "HEAD") return;
    if (origin === publicUrl.origin) return;
    if (local && origin === `http://${request.headers.host}`) return;
    throw new ApiError(403, "requests from other websites are not allowed");
  };

  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    checkOrigin(request);
    if (request.routeOptions.config.public) return;
    const token = request.cookies[cookieName];
    request.account = token ? ((await accounts.authenticate(token)) ?? null) : null;
    if (request.account === null) throw new ApiError(401, "log in first");
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: error.message });
    logger.error("request failed", {
      method: request.method,
      route: request.routeOptions.url,
      reason: error.message,
    });
    return reply.code(500).send({ error: "internal error" });
  });
  app.setNotFoundHandler(() => {
    throw new ApiError(404, "not found");
  });

  const accountOf = (request: FastifyRequest): Account => {
    if (request.account === null) throw new ApiError(401, "log in first");
    return request.account;
  };
  const session = ({ id, email, name }: Account): SessionView => ({ user: { id, email, name } });

  app.get("/api/v1/health", { config: { public: true } }, async () => ({ status: "ok" }));

  app.post("/api/v1/session", { config: { public: true } }, async (request, reply) => {
    const { email, password } = parse(Login, request.body);
    let token: string | undefined;
    try {
      token = await accounts.login(email, password);
    } catch (error) {
      if (error instanceof BusyError) throw new ApiError(429, error.message);
      throw error;
    }
    const account = token === undefined ? undefined : await accounts.authenticate(token);
    if (token === undefined || account === undefined) {
      // Without the address: people type passwords into the wrong field.
      logger.warn("login failed");
      throw new ApiError(401, "wrong e-mail address or password");
    }
    logger.info("login", { userId: account.id });
    reply.setCookie(cookieName, token, { ...cookieOptions, maxAge: 30 * 24 * 3600 });
    return session(account);
  });
  app.get("/api/v1/session", async (request) => session(accountOf(request)));
  app.delete("/api/v1/session", async (request, reply) => {
    await accounts.logout(request.cookies[cookieName] as string);
    reply.clearCookie(cookieName, cookieOptions);
    return reply.code(204).send();
  });

  app.post("/api/v1/password", async (request, reply) => {
    const { current, password } = parse(PasswordChange, request.body);
    const { id, email } = accountOf(request);
    const token = request.cookies[cookieName] as string;
    let changed: boolean;
    try {
      changed = await accounts.changePassword(email, { current, next: password, token });
    } catch (error) {
      if (error instanceof BusyError) throw new ApiError(429, error.message);
      if (error instanceof AccountError) throw new ApiError(400, error.message);
      throw error;
    }
    if (!changed) {
      logger.warn("password change refused", { userId: id });
      // Not 401: the login itself is still valid.
      throw new ApiError(403, "the current password is wrong");
    }
    logger.info("password changed", { userId: id });
    return reply.code(204).send();
  });

  app.get("/api/v1/projects", async (request) => ({
    projects: await readProjects(pool, accountOf(request).orgIds, options.budgetOf),
  }));
  app.get("/api/v1/costs", async (request) => {
    const { period } = parse(CostQuery, request.query);
    return { costs: await readCosts(pool, accountOf(request).orgIds, period) };
  });
  app.get("/api/v1/tasks", async (request) => ({
    tasks: await readTasks(pool, accountOf(request).orgIds, await options.tasks()),
  }));
  app.post("/api/v1/projects/:slug/tasks/:name/start", async (request) => {
    const { slug, name } = parse(TaskParams, request.params);
    const { id, orgIds } = accountOf(request);
    const { rows } = await pool.query<{ id: string; orgId: string }>(
      `select id, org_id as "orgId" from projects where slug = $1 and org_id = any($2)`,
      [slug, orgIds],
    );
    const project = rows[0];
    const found = (await options.tasks()).find(
      ({ projectId, task }) => projectId === project?.id && task.name === name,
    );
    if (project === undefined || found === undefined) throw new ApiError(404, "no such task");
    if (found.task.on.type === "pull-request") {
      throw new ApiError(409, "this task needs a pull request to work on; it starts by itself");
    }
    const { started, ticketId, externalId } = await store.startTask(
      { orgId: project.orgId, projectId: project.id, task: found.task },
      { type: "user", id },
    );
    if (!started) throw new ApiError(409, `${externalId} of this task is still open`);
    return readTicket(pool, orgIds, ticketId);
  });
  app.get("/api/v1/tickets", async (request) =>
    readTickets(pool, accountOf(request).orgIds, parse(TicketQuery, request.query)),
  );

  const ticketOf = async (request: FastifyRequest) => {
    const { id } = parse(Id, request.params);
    const ticket = await readTicket(pool, accountOf(request).orgIds, id);
    if (ticket === undefined) throw new ApiError(404, "no such ticket");
    return ticket;
  };
  app.get("/api/v1/tickets/:id", ticketOf);

  app.get("/api/v1/runs/:id/log", async (request) => {
    const { id } = parse(Id, request.params);
    const { after } = parse(LogQuery, request.query);
    const log = await readRunLog({ pool, logs, agent }, accountOf(request).orgIds, id, after);
    if (log === undefined) throw new ApiError(404, "no such run");
    return log;
  });

  /** Applies a human's event, if `check` still agrees once the ticket is locked. */
  const act = async (
    request: FastifyRequest,
    event: TicketEvent,
    check: (state: TicketState, config: FactoryConfig) => void,
  ) => {
    const ticket = await ticketOf(request);
    if (!options.isConfigured(ticket.project)) {
      throw new ApiError(409, "the ticket's project is no longer configured");
    }
    const actor = { type: "user", id: accountOf(request).id } as const;
    const { ignored } = await store.submit(ticket.id, event, actor, check);
    if (ignored !== undefined) throw new ApiError(409, ignored);
    return ticketOf(request);
  };

  app.post("/api/v1/tickets/:id/decision", async (request) => {
    const { stage, attempt, decision, comment } = parse(Decision, request.body);
    const { email, name } = accountOf(request);
    const feedback = decision === "rejected" ? [{ author: name, body: comment }] : [];
    return act(request, { type: "gate.decided", stage, decision, feedback }, (state, config) => {
      if (state.phase !== "gate" && state.phase !== "manual") {
        throw new ApiError(409, "the ticket is not waiting for a decision");
      }
      if (state.stage !== stage || state.attempt !== attempt) {
        throw new ApiError(409, "the ticket has moved on; look at its current state first");
      }
      const definition = config.stages.find((candidate) => candidate.name === stage);
      // A task may have been changed from an agent to a command, which has no gate.
      if (definition === undefined || definition.kind === "command") {
        throw new ApiError(409, `there is no stage \`${stage}\` to decide now`);
      }
      // A deploy stage has approvers per environment, but is decided as a whole.
      const gates =
        "gate" in definition
          ? [definition.gate]
          : definition.environments.map((environment) => environment.gate);
      for (const gate of gates) {
        const approvers = resolveApprovers(gate.approvers, options.approvers);
        if (approvers && !approvers.some((login) => login.toLowerCase() === email.toLowerCase())) {
          throw new ApiError(403, `only the approvers of \`${stage}\` may decide this`);
        }
      }
    });
  });
  app.post("/api/v1/tickets/:id/retry", async (request) =>
    act(request, { type: "ticket.retried" }, (state) => {
      if (state.phase !== "blocked") throw new ApiError(409, "the ticket is not blocked");
    }),
  );
  app.post("/api/v1/tickets/:id/cancel", async (request) =>
    act(request, { type: "ticket.cancelled" }, (state) => {
      if (state.status === "done" || state.status === "cancelled") {
        throw new ApiError(409, `the ticket is ${state.status} already`);
      }
    }),
  );

  // Whatever is not a route of the API needs a login to find out, and is not a page either.
  app.get("/api/*", async () => {
    throw new ApiError(404, "not found");
  });
  if (options.pages) servePages(app, options.pages);

  return app;
}
