import { createPublicKey, verify } from "node:crypto";
import { type Api, ApiError } from "./api.js";
import { age, dollars, json, logLine, type Paint, shorten, table, where } from "./format.js";
import type {
  AutonomyView,
  ChangesView,
  DeliveryView,
  FollowUpView,
  ProjectView,
  ReadinessView,
  RunLogView,
  RunView,
  TaskView,
  TicketDetailView,
  TicketView,
} from "./types.js";

/** What a command works with: the API, where it writes, and the clock. */
export interface Context {
  api: Api;
  out: (text: string) => void;
  paint: Paint;
  /** Prints the answer as nightmill gave it, for scripts. */
  json: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Wrong use of a command: what to do instead. */
export class UsageError extends Error {}

/**
 * A ticket by nightmill's id, by its id in the tracker such as `SHOP-12`, or
 * as `<project>/<id>` where two projects have the same id.
 */
export async function findTicket(api: Api, reference: string): Promise<TicketDetailView> {
  if (UUID.test(reference)) return api.get<TicketDetailView>(`/tickets/${reference}`);
  const slash = reference.lastIndexOf("/");
  const project = slash > 0 ? reference.slice(0, slash) : undefined;
  const external = (slash > 0 ? reference.slice(slash + 1) : reference).toLowerCase();
  const query = new URLSearchParams({ status: "all", limit: "500" });
  if (project !== undefined) query.set("project", project);
  const { tickets } = await api.get<{ tickets: TicketView[] }>(`/tickets?${query}`);
  const found = tickets.filter((ticket) => ticket.externalId.toLowerCase() === external);
  if (found.length === 0) throw new UsageError(`no ticket ${reference} that you can see`);
  if (found.length > 1) {
    const names = found.map((ticket) => `${ticket.project}/${ticket.externalId}`).join(", ");
    throw new UsageError(`${reference} is in more than one project: name one, such as ${names}`);
  }
  return api.get<TicketDetailView>(`/tickets/${(found[0] as TicketView).id}`);
}

export async function tickets(
  context: Context,
  options: { project?: string | undefined; status?: string | undefined; all?: boolean | undefined },
): Promise<void> {
  const query = new URLSearchParams();
  if (options.project) query.set("project", options.project);
  if (options.all) query.set("status", "all");
  else if (options.status) query.set("status", options.status);
  const { tickets: found } = await context.api.get<{ tickets: TicketView[] }>(
    `/tickets${query.size > 0 ? `?${query}` : ""}`,
  );
  if (context.json) return context.out(json(found));
  if (found.length === 0) return context.out("No tickets.");
  const { paint } = context;
  context.out(
    table([
      ["TICKET", "PROJECT", "WHERE", "SINCE", "TITLE"].map(paint.dim),
      ...found.map((ticket) => [
        paint.bold(ticket.externalId),
        ticket.project,
        colorOf(ticket, paint)(where(ticket)),
        age(ticket.since, context.now()),
        shorten(ticket.title, 60),
      ]),
    ]),
  );
}

/** The projects' tasks: what starts them, when they are due, and their latest ticket. */
export async function tasks(
  context: Context,
  options: { project?: string | undefined },
): Promise<void> {
  const { tasks: all } = await context.api.get<{ tasks: TaskView[] }>("/tasks");
  const found = all.filter((task) => !options.project || task.project === options.project);
  if (context.json) return context.out(json(found));
  if (found.length === 0) return context.out("No tasks.");
  const { paint } = context;
  const now = context.now();
  const due = (task: TaskView) => {
    if (task.problem) return paint.red(task.problem);
    if (task.busy) return paint.yellow("its last ticket is still open");
    if (task.next === null) return task.startable ? "by hand" : "";
    const at = Date.parse(task.next);
    return at <= now ? "now" : `in ${age(new Date(now).toISOString(), at)}`;
  };
  context.out(
    table([
      ["TASK", "STARTS", "DUE", "LAST", "WHAT"].map(paint.dim),
      ...found.map((task) => [
        paint.bold(`${task.project}/${task.name}`),
        task.trigger,
        due(task),
        task.last ? `${task.last.externalId} ${task.last.status}` : "",
        shorten(task.description ?? "", 50),
      ]),
    ]),
  );
}

/**
 * What agents proposed and left alone, still open: `list`, or `start` or
 * `dismiss` one by the start of its id, as the list shows it.
 */
export async function followUps(
  context: Context,
  action: string | undefined,
  id: string | undefined,
  options: { project?: string | undefined },
): Promise<void> {
  const query = options.project ? `?project=${encodeURIComponent(options.project)}` : "";
  const { followUps: all } = await context.api.get<{ followUps: FollowUpView[] }>(
    `/follow-ups${query}`,
  );
  const { paint } = context;
  if (action === undefined || action === "list") {
    if (context.json) return context.out(json(all));
    if (all.length === 0) return context.out("No follow-ups proposed.");
    context.out(
      table([
        ["ID", "PROPOSED ON", "FOLLOW-UP"].map(paint.dim),
        ...all.map((each) => [
          paint.bold(each.id.slice(0, 8)),
          `${each.project}/${each.ticket}`,
          shorten(each.title, 70),
        ]),
      ]),
    );
    return;
  }
  if (action !== "start" && action !== "dismiss") {
    throw new UsageError("nightmill follow-ups [start|dismiss <id>]");
  }
  if (id === undefined || !/^[0-9a-f-]{4,36}$/i.test(id)) {
    throw new UsageError(`which one? nightmill follow-ups ${action} <id>, as the list shows it`);
  }
  const found = all.filter((each) => each.id.startsWith(id.toLowerCase()));
  if (found.length !== 1) {
    throw new UsageError(
      found.length === 0
        ? `no follow-up ${id} is proposed`
        : `${id} is more than one: say more of it`,
    );
  }
  const [followUp] = found as [FollowUpView];
  const path = `/tickets/${followUp.ticketId}/follow-ups/${followUp.id}/${action}`;
  if (action === "dismiss") {
    await context.api.post(path);
    if (context.json) return context.out(json({ dismissed: followUp.id }));
    return context.out(`Dismissed: ${followUp.title}`);
  }
  const started = await context.api.post<{ ticket: string; ticketId: string }>(path);
  if (context.json) return context.out(json(started));
  context.out(`Started as ${followUp.project}/${started.ticket}: ${followUp.title}`);
}

/** Starts a task now, as its schedule would: `<project>/<task>`. */
export async function startTask(context: Context, reference: string): Promise<void> {
  const [project, name, ...rest] = reference.split("/");
  if (!project || !name || rest.length > 0) {
    throw new UsageError("which task? nightmill start <project>/<task>");
  }
  const ticket = await context.api.post<TicketView>(
    `/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(name)}/start`,
  );
  if (context.json) return context.out(json(ticket));
  context.out(
    `Started: ${context.paint.bold(ticket.externalId)} ${shorten(ticket.title, 60)}, ${where(ticket)}.`,
  );
  context.out(`Follow it: nightmill logs ${ticket.externalId} -f`);
}

function colorOf(ticket: Pick<TicketView, "status" | "phase">, paint: Paint) {
  if (ticket.phase === "blocked" || ticket.phase === "failed") return paint.red;
  if (ticket.status === "waiting") return paint.yellow;
  if (ticket.status === "done") return paint.green;
  return (text: string) => text;
}

export async function show(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  if (context.json) return context.out(json(ticket));
  const { paint, out } = context;
  out(`${paint.bold(`${ticket.project}/${ticket.externalId}`)}  ${ticket.title}`);
  out(`${colorOf(ticket, paint)(where(ticket))}, since ${age(ticket.since, context.now())} ago`);
  if (ticket.reason) out(`Why: ${ticket.reason}`);
  if (ticket.summary) out(`The agent says: ${shorten(ticket.summary, 400)}`);
  if (ticket.phase === "question" && ticket.questions) {
    out(questionsText(ticket));
  }
  if (ticket.change) out(`Pull request: ${ticket.change.url}`);
  if (ticket.risk) out(`Risk: ${ticket.risk.level}`);
  out(`Cost: ${dollars(ticket.costMicroUsd)}`);
  out(`Open: ${context.api.url}/tickets/${ticket.id}`);
  if (ticket.runs.length > 0) {
    out("");
    out(
      table([
        ["RUN", "STAGE", "STATUS", "MODEL", "COST", "STARTED"].map(paint.dim),
        ...ticket.runs.map((run) => [
          run.id,
          `${run.stage} #${run.attempt}`,
          run.status,
          run.model ?? "",
          dollars(run.costMicroUsd),
          run.startedAt ? `${age(run.startedAt, context.now())} ago` : "",
        ]),
      ]),
    );
  }
}

/**
 * The run to show the log of: by its id, or of a ticket: the latest, or of
 * the stage, and of the attempt, it names.
 */
export async function findRun(
  api: Api,
  reference: string,
  options: { stage?: string | undefined; attempt?: number | undefined },
): Promise<{ run: string; ticket?: TicketDetailView; about?: RunView }> {
  if (UUID.test(reference) && options.stage === undefined) {
    try {
      const ticket = await api.get<TicketDetailView>(`/tickets/${reference}`);
      return pickRun(ticket, options);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      return { run: reference };
    }
  }
  return pickRun(await findTicket(api, reference), options);
}

function pickRun(
  ticket: TicketDetailView,
  options: { stage?: string | undefined; attempt?: number | undefined },
): { run: string; ticket: TicketDetailView; about: RunView } {
  const runs = ticket.runs
    .filter((run) => options.stage === undefined || run.stage === options.stage)
    .filter((run) => options.attempt === undefined || run.attempt === options.attempt)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const run = runs[0];
  if (run === undefined) {
    const what = [
      options.stage && `of ${options.stage}`,
      options.attempt !== undefined && `#${options.attempt}`,
    ]
      .filter(Boolean)
      .join(" ");
    throw new UsageError(`${ticket.externalId} has no run${what ? ` ${what}` : ""} yet`);
  }
  return { run: run.id, ticket, about: run };
}

export async function logs(
  context: Context,
  reference: string,
  options: {
    stage?: string | undefined;
    attempt?: number | undefined;
    follow?: boolean | undefined;
  },
): Promise<void> {
  const { run, about } = await findRun(context.api, reference, options);
  const { paint, out } = context;
  if (about && !context.json) {
    out(paint.dim(`${about.stage} #${about.attempt}, ${about.status}, run ${run}`));
  }
  let after = 0;
  for (;;) {
    const log = await context.api.get<RunLogView>(`/runs/${run}/log?after=${after}`);
    if (log.deleted) {
      out("The log was deleted: it was older than the instance keeps logs.");
      return;
    }
    if (log.start !== after && after !== 0) out(paint.yellow("— the log started again —"));
    for (const entry of log.entries) out(context.json ? json(entry, 0) : logLine(entry, paint));
    after = log.next;
    if (log.more) continue;
    if (log.ended || !options.follow) return;
    await context.sleep(2000);
  }
}

export async function changes(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const found = await context.api.get<ChangesView>(`/tickets/${ticket.id}/changes`);
  if (context.json) return context.out(json(found));
  const { paint, out } = context;
  if (found.url) out(`Pull request: ${found.url}`);
  const rows = (files: ChangesView["files"], prefix = "") =>
    files.map((file) => [
      paint.green(`+${file.added}`),
      paint.red(`-${file.deleted}`),
      `${prefix}${file.from ? `${file.from} → ` : ""}${file.path}${file.removed ? " (removed)" : ""}`,
      file.quiet
        ? paint.dim(file.quiet)
        : file.risks
            .map((risk) => (risk.level === "high" ? paint.red : paint.yellow)(risk.text))
            .join("; "),
    ]);
  out(table(rows(found.files)));
  for (const other of found.related ?? []) {
    out("");
    out(`${paint.bold(other.name)}: ${other.url}`);
    out(
      table(
        rows(
          other.files.map((file) => ({
            ...file,
            from: null,
            binary: false,
            quiet: null,
            risks: [],
          })),
          `${other.name}:`,
        ),
      ),
    );
  }
}

/** Decides the gate the ticket waits at, as the web page's Approve and Request changes do. */
export async function decide(
  context: Context,
  reference: string,
  decision: "approved" | "rejected",
  comment: string,
): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  if (ticket.status !== "waiting" || ticket.stage === null) {
    throw new UsageError(`${ticket.externalId} waits for no decision: it is ${where(ticket)}`);
  }
  if (decision === "rejected" && comment.trim() === "") {
    throw new UsageError("say what to change, with -m");
  }
  const after = await context.api.post<TicketView>(`/tickets/${ticket.id}/decision`, {
    stage: ticket.stage,
    attempt: ticket.attempt,
    decision,
    comment,
  });
  context.out(
    `${decision === "approved" ? "Approved" : "Sent back"}: ${after.externalId} is now ${where(after)}.`,
  );
}

/** What the agent asks, numbered, with how to answer. */
function questionsText(ticket: TicketView): string {
  const lines = (ticket.questions ?? []).map(({ question, options, assumption }, index) => {
    const parts = [`  ${index + 1}. ${question}`];
    if (options.length > 0) parts.push(`     suggested: ${options.join(" | ")}`);
    if (assumption !== undefined) parts.push(`     left empty, it takes: ${assumption}`);
    return parts.join("\n");
  });
  const blanks = (ticket.questions ?? []).map(() => '"…"').join(" ");
  return [
    "The agent asks:",
    ...lines,
    `Answer with: nightmill answer ${ticket.externalId} ${blanks}  ("" leaves one to the agent)`,
  ].join("\n");
}

/** Answers what the agent asks, one answer per question in their order, as the web page does. */
export async function answer(
  context: Context,
  reference: string,
  answers: readonly string[],
): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const questions = ticket.questions ?? [];
  if (ticket.phase !== "question" || ticket.stage === null || questions.length === 0) {
    throw new UsageError(`the agent of ${ticket.externalId} asks nothing: it is ${where(ticket)}`);
  }
  if (answers.length !== questions.length) {
    throw new UsageError(
      `${questions.length === 1 ? "1 question" : `${questions.length} questions`}: give one answer each\n${questionsText(ticket)}`,
    );
  }
  const after = await context.api.post<TicketView>(`/tickets/${ticket.id}/answers`, {
    stage: ticket.stage,
    attempt: ticket.attempt,
    answers,
  });
  if (context.json) return context.out(json(after));
  context.out(`Answered: ${after.externalId} is now ${where(after)}.`);
}

/** Takes the ticket over: nightmill waits, and says how to get at its branch. */
export async function take(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const after = await context.api.post<TicketDetailView>(`/tickets/${ticket.id}/take`);
  if (context.json) return context.out(json(after));
  const { out, paint } = context;
  out(`${paint.bold(after.externalId)} is yours: nightmill waits until you give it back.`);
  const branch = after.change?.branch;
  out("");
  if (branch !== undefined) {
    out(`  git fetch origin ${branch}`);
    out(`  git switch ${branch}`);
  } else if (after.change) {
    out(`  Work on the branch of ${after.change.url}`);
  }
  out("");
  out("Commit and push to that branch. When you are done:");
  out(`  nightmill give-back ${after.externalId} -m "what you did, and what is left"`);
}

/** Gives it back: the stage runs again from what was pushed, and goes through its gate. */
export async function giveBack(
  context: Context,
  reference: string,
  message: string,
): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  if (ticket.phase !== "taken") {
    throw new UsageError(`nobody has taken ${ticket.externalId} over: it is ${where(ticket)}`);
  }
  const after = await context.api.post<TicketView>(`/tickets/${ticket.id}/give-back`, { message });
  if (context.json) return context.out(json(after));
  context.out(
    `Given back: the agent goes on from your commits, and ${after.externalId} is ${where(after)}. Do not push to its branch any more.`,
  );
}

/**
 * Reports that a ticket's merged change failed afterwards, or with `dismiss`
 * says the recorded failure was none (administrators).
 */
export async function failure(
  context: Context,
  reference: string,
  options: { reason: string; dismiss: boolean },
): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  if (!options.dismiss && options.reason.trim() === "") {
    throw new UsageError('say what went wrong: nightmill failure <ticket> -m "what failed"');
  }
  const after = options.dismiss
    ? (await context.api.request<TicketDetailView>("DELETE", `/tickets/${ticket.id}/failure`)).data
    : await context.api.post<TicketDetailView>(`/tickets/${ticket.id}/failure`, {
        reason: options.reason.trim(),
      });
  if (context.json) return context.out(json(after));
  context.out(
    options.dismiss
      ? `${after.externalId}: the failure no longer counts.`
      : `${after.externalId}: recorded as a change failure.`,
  );
}

/** Each project's autonomy, or one's; `restore` gives back what nightmill took (admins). */
export async function autonomy(
  context: Context,
  slug: string | undefined,
  options: { restore: boolean },
): Promise<void> {
  if (options.restore) {
    if (slug === undefined)
      throw new UsageError("say which: nightmill autonomy <project> --restore");
    const { autonomy: after } = await context.api.post<{ autonomy: AutonomyView | null }>(
      `/projects/${encodeURIComponent(slug)}/autonomy/restore`,
    );
    if (context.json) return context.out(json(after));
    return context.out(`${slug}: its autonomy is restored, from its next run on.`);
  }
  const { projects } = await context.api.get<{ projects: ProjectView[] }>("/projects");
  const shown = projects.filter(
    (project) => !project.removed && (slug === undefined || project.slug === slug),
  );
  if (slug !== undefined && shown.length === 0) {
    throw new UsageError(`there is no project ${slug} that you may see`);
  }
  if (context.json) {
    return context.out(
      json(shown.map((project) => ({ project: project.slug, autonomy: project.autonomy ?? null }))),
    );
  }
  const share = (part: number, whole: number) =>
    whole === 0 ? "-" : `${Math.round((part / whole) * 100)}%`;
  const { paint } = context;
  context.out(
    table([
      ["PROJECT", "AUTONOMY", "MERGED", "FAILED", "REWORK", "WHY"].map(paint.dim),
      ...shown.map((project) => {
        const view = project.autonomy;
        if (!view) return [project.slug, "-", "-", "-", "-", ""];
        const { record } = view;
        return [
          project.slug,
          view.level === "tightened" ? paint.yellow("tightened") : view.level,
          String(record.merged),
          share(record.failures, record.merged),
          share(record.rework, record.merged),
          view.reason ?? view.suggestion ?? "",
        ];
      }),
    ]),
  );
}

/** How ready a project's repository is; `tickets` makes tickets of what is missing (admins). */
export async function readiness(
  context: Context,
  slug: string | undefined,
  options: { tickets: boolean },
): Promise<boolean> {
  if (slug === undefined) throw new UsageError("say which: nightmill readiness <project>");
  const path = `/projects/${encodeURIComponent(slug)}/readiness`;
  if (options.tickets) {
    const { tickets } = await context.api.post<{
      tickets: { finding: string; ticket: string | null; started: boolean; reason?: string }[];
    }>(`${path}/tickets`, {});
    if (context.json) {
      context.out(json(tickets));
      return true;
    }
    if (tickets.length === 0) context.out("Nothing is missing: no tickets.");
    for (const each of tickets) {
      context.out(
        each.started
          ? `${each.ticket}: ${each.finding}`
          : `${each.finding}: not started, ${each.reason ?? ""}`,
      );
    }
    return true;
  }
  const { readiness: found } = await context.api.get<{ readiness: ReadinessView }>(path);
  if (context.json) {
    context.out(json(found));
    return found.level === "ready";
  }
  const { paint } = context;
  const level = { ready: "ready", partly: "partly ready", "not-ready": "not ready yet" }[
    found.level
  ];
  context.out(`${slug}: ${found.score} of 100, ${level} (commit ${found.commit.slice(0, 8)})`);
  for (const finding of found.findings) {
    context.out(
      `${finding.ok ? paint.green("yes    ") : paint.yellow("not yet")} ${finding.title}: ${paint.dim(finding.detail)}`,
    );
    if (finding.advice) context.out(`        ${finding.advice}`);
  }
  return found.level === "ready";
}

export async function retry(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const after = await context.api.post<TicketView>(`/tickets/${ticket.id}/retry`);
  context.out(`${after.externalId} runs ${after.stage ?? ""} again.`);
}

export async function cancel(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const after = await context.api.post<TicketView>(`/tickets/${ticket.id}/cancel`);
  context.out(`${after.externalId} is ${after.status}.`);
}

/** Prints a ticket's evidence package, as nightmill signed it: a record to keep for audits. */
export async function evidence(context: Context, reference: string): Promise<void> {
  const ticket = await findTicket(context.api, reference);
  const found = await context.api.get<unknown>(`/tickets/${ticket.id}/evidence`);
  context.out(json(found));
}

/**
 * Checks a kept evidence package against the key nightmill signs them with:
 * true if nothing in it changed since.
 */
export async function checkEvidence(context: Context, text: string): Promise<boolean> {
  let signed: { signature?: { algorithm: string; keyId: string; value: string } | null };
  try {
    signed = JSON.parse(text) as typeof signed;
  } catch {
    throw new UsageError("that is not an evidence package: it is no JSON");
  }
  const { signature, ...rest } = signed;
  if (signature === undefined || signature === null) {
    context.out("not signed: the instance had no key to sign with");
    return false;
  }
  const key = await context.api.get<{ keyId: string; publicKey: string }>("/evidence/key");
  if (key.keyId !== signature.keyId) {
    context.out(`signed by another key (${signature.keyId}) than this instance's (${key.keyId})`);
    return false;
  }
  const valid =
    signature.algorithm === "ed25519" &&
    verify(
      null,
      Buffer.from(canonicalJson(rest)),
      createPublicKey(key.publicKey),
      Buffer.from(signature.value, "base64"),
    );
  context.out(
    valid
      ? context.paint.green(`valid: unchanged since nightmill signed it with key ${key.keyId}`)
      : context.paint.red("not valid: it changed since nightmill signed it"),
  );
  return valid;
}

/** As the server makes it: JSON with sorted keys and no spaces. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** Where an emergency stop acts: the instance, or a project group or project. */
export interface StopWhere {
  group?: string | undefined;
  project?: string | undefined;
}

function stopTarget({ group, project }: StopWhere): { scope: string; name?: string } {
  if (group !== undefined && project !== undefined) {
    throw new UsageError("name a project group or a project, not both");
  }
  if (group !== undefined) return { scope: "group", name: group };
  if (project !== undefined) return { scope: "project", name: project };
  return { scope: "instance" };
}

const STOPPED_WHERE = (scope: string, name: string) =>
  scope === "instance"
    ? "all runs"
    : scope === "group"
      ? `the project group ${name}`
      : `the project ${name}`;

/** Stops all runs where it says, and holds those to come, until `resume`. */
export async function stop(context: Context, where: StopWhere, reason: string): Promise<void> {
  if (reason.trim() === "") throw new UsageError('say why, with -m "reason"');
  const target = stopTarget(where);
  const { data } = await context.api.request<{ stopped: number }>("PUT", "/stops", {
    ...target,
    reason,
  });
  context.out(
    `Stopped ${STOPPED_WHERE(target.scope, target.name ?? "")}: ${data.stopped} running run${data.stopped === 1 ? "" : "s"} stopped, and none starts until \`nightmill resume\`.`,
  );
}

export async function resume(context: Context, where: StopWhere): Promise<void> {
  const { scope, name } = stopTarget(where);
  const query = new URLSearchParams({ scope, ...(name !== undefined && { name }) });
  await context.api.request("DELETE", `/stops?${query}`);
  context.out(`Resumed ${STOPPED_WHERE(scope, name ?? "")}: their tickets go on.`);
}

/** What runs cost, as CSV: by UTC day, project, stage and model. */
export async function costs(
  context: Context,
  options: { from?: string | undefined; to?: string | undefined },
): Promise<void> {
  const query = new URLSearchParams();
  if (options.from !== undefined) query.set("from", options.from);
  if (options.to !== undefined) query.set("to", options.to);
  const asked = query.size > 0 ? `?${query}` : "";
  const text = await context.api.getText(`/costs/export${asked}`);
  context.out(text.replace(/\r\n/g, "\n").replace(/\n$/, ""));
}

export async function stops(context: Context): Promise<void> {
  const found = await context.api.get<{
    stops: { scope: string; name: string; reason: string; by: string; at: string }[];
  }>("/stops");
  if (context.json) return context.out(json(found));
  if (found.stops.length === 0) return context.out("Nothing is stopped.");
  for (const each of found.stops) {
    context.out(
      `${context.paint.red(STOPPED_WHERE(each.scope, each.name))}: ${each.reason} (${each.by}, ${age(each.at, context.now())} ago)`,
    );
  }
}

/** How all projects, a group or a project delivered, week by week, the latest first. */
export async function delivery(
  context: Context,
  options: { project?: string | undefined; group?: string | undefined; weeks?: string | undefined },
): Promise<void> {
  if (options.project !== undefined && options.group !== undefined) {
    throw new UsageError("give --project or --group, not both");
  }
  const weeks = options.weeks ?? "12";
  if (!/^\d+$/.test(weeks) || Number(weeks) < 1 || Number(weeks) > 52) {
    throw new UsageError("--weeks is a number from 1 to 52");
  }
  const { scopes } = await context.api.get<DeliveryView>(`/delivery?weeks=${weeks}`);
  const [kind, name] =
    options.project !== undefined
      ? (["project", options.project] as const)
      : options.group !== undefined
        ? (["group", options.group] as const)
        : (["all", "all projects"] as const);
  const scope = scopes.find((each) => each.kind === kind && each.name === name);
  if (scope === undefined) {
    throw new UsageError(`there is no ${kind} ${name} that you may see`);
  }
  if (context.json) return context.out(json(scope));
  const share = (part: number, whole: number) =>
    whole === 0 ? "-" : `${Math.round((part / whole) * 100)}%`;
  const hours = (value: number | null) =>
    value === null ? "-" : value < 48 ? `${Math.round(value)} h` : `${(value / 24).toFixed(1)} d`;
  const { paint } = context;
  context.out(
    table([
      [
        "WEEK OF",
        "ACCEPTED",
        "LEAD TIME",
        "AUTONOMOUS",
        "INTERVENED",
        "REWORK",
        "FAILED",
        "PER TICKET",
        "ALERTS",
      ].map(paint.dim),
      ...[...scope.weeks]
        .reverse()
        .map((week) => [
          week.week,
          String(week.merged),
          hours(week.leadTimeHours.median),
          share(week.autonomous, week.merged),
          share(week.interventions, week.merged),
          share(week.rework, week.merged),
          share(week.failures, week.merged),
          week.merged === 0 ? "-" : dollars(week.costMicroUsd / week.merged),
          String(week.alerts),
        ]),
    ]),
  );
}
