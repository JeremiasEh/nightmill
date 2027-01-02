import { parseArgs } from "node:util";
import {
  describeTrigger,
  type FactoryConfig,
  nextTime,
  type TicketEvent,
  type TicketState,
} from "@nightmill/core";
import type { AgentEvent, AgentRuntime } from "@nightmill/sdk";
import { AccountError, Accounts, RoleCatalog, type RunLogs, TicketStore } from "@nightmill/server";
import type { Pool } from "pg";

export const USAGE = `usage: nightmill <command>

  status [--all]            tickets in progress; with --all, finished ones too
  show <ticket>             a ticket's runs and history
  logs <ticket> [--run <n>] [--stage <stage>] [--raw]
                            what the agent did in the last run, or in run <n>;
                            with --raw, its full output as JSON lines
  tasks                     tasks of all projects, and when they are due
  start <project>/<task>    start a task now
  approve <ticket>          approve the stage the ticket waits at
  request-changes <ticket> <what to change>
                            send the stage back to the agent, with what to change
  answer <ticket> <answers> answer what the agent asks, in one text
  retry <ticket>            run a blocked stage again
  cancel <ticket>           stop working on a ticket
  user add <email> [--name <name>] [--role <role>]
                            create an account for the web interface; prints its password
                            (default role: admin)
  user role <email> <role>  change what an account may do
  user list                 accounts and when they were last seen
  user password <email>     set a new password, and log the account out
  user remove <email>       take away an account's access
  config show               the settings that count, and where each comes from
  config export [--all]     the settings stored in nightmill, as YAML; with --all,
                            also those nightmill.yaml sets as configuration as code
  config apply <file> [--comment <text>]
                            store settings from a YAML file; the server restarts
  config move <key>         store a setting as nightmill.yaml sets it, such as projects:
                            with settings.fromFile, to change it in nightmill once it is
                            removed from the file
  config history            who changed the settings when
  pack list                 the stage packs, at which tag, and what the server read
  pack tags <name>          the tags of a stage pack's repository
  pack update <name> <tag or commit> [--dry-run]
                            read a stage pack there, show what changes in the library,
                            and store it; the server restarts
  secret list               secrets set in nightmill (never their values)
  secret set <name>         set one from standard input, such as github_private_key;
                            a file in the secrets directory wins over it
  secret remove <name>      remove one set in nightmill
  secret decrypt            a download of the secrets (Setup → Backups) from standard
                            input, as a tar to standard output; the passphrase in
                            NIGHTMILL_PASSPHRASE
  secrets-key wrap          the key of the stored secrets, wrapped by the key service
                            of secretsKey.kms, to standard output: save it as
                            secrets_key.wrapped, then delete secrets_key
  secrets-key check         whether the key service opens secrets_key.wrapped
  backup decrypt <name>     decrypt a copy of a backup from standard input to standard
                            output; <name> is the backup's, such as
                            nightmill-20261217T030000Z.dump
  audit verify              whether the audit log's hash chain is whole, and its last
                            entry, to write down elsewhere
  audit export [--after <n>] [-f]
                            its entries after entry <n> as JSON lines, oldest first,
                            for a SIEM or \`| logger\` (syslog); -f keeps going
  check                     check every project: access, factory.yaml, tickets
  validate <factory.yaml>   check a local file
  version                   the version of nightmill

<ticket> is the tracker's id, or <project>/<id> if several projects have it.
`;

/** A mistake of the user; shown without a stack trace. */
export class UsageError extends Error {}

export interface CommandEnvironment {
  pool: Pool;
  configFor: (projectId: string) => Promise<FactoryConfig>;
  logs: RunLogs;
  /** The agent that made a run, to read its output. */
  agent: (name: string) => Promise<AgentRuntime | undefined>;
  write: (text: string) => void;
}

interface TicketRow {
  id: string;
  project: string;
  externalId: string;
  title: string;
  status: string;
}

/** Text from tickets and agents may contain control characters that would drive the terminal. */
function plain(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what it removes
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

function table(rows: string[][]): string {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => row[i]?.length ?? 0)));
  return rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .map((line) => `${line}\n`)
    .join("");
}

/** A run's duration in seconds, short: `45s`, `4m 05s`, `1h 02m`; `-` if it has not started. */
export function duration(seconds: number | null): string {
  if (seconds === null) return "-";
  const whole = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, "0");
  if (whole < 60) return `${whole}s`;
  if (whole < 3600) return `${Math.floor(whole / 60)}m ${two(whole % 60)}s`;
  return `${Math.floor(whole / 3600)}h ${two(Math.floor(whole / 60) % 60)}m`;
}

async function findTicket(pool: Pool, reference: string): Promise<TicketRow> {
  const slash = reference.indexOf("/");
  const { rows } = await pool.query<TicketRow>(
    `select t.id, p.slug as project, t.external_id as "externalId", t.title, t.status
     from tickets t join projects p on p.id = t.project_id
     where t.external_id = $1 or (p.slug = $2 and t.external_id = $3)`,
    [reference, reference.slice(0, Math.max(0, slash)), reference.slice(slash + 1)],
  );
  const [ticket, ...others] = rows;
  if (ticket === undefined) throw new UsageError(`no ticket ${reference}`);
  if (others.length > 0) {
    const names = rows.map((row) => `${row.project}/${row.externalId}`).join(", ");
    throw new UsageError(`several tickets match ${reference}: ${names}`);
  }
  return ticket;
}

async function status({ pool, write }: CommandEnvironment, all: boolean): Promise<void> {
  const { rows } = await pool.query(
    `select p.slug, t.external_id, t.status, t.current_stage, t.title,
       (select e.payload->'state' from ticket_events e
        where e.ticket_id = t.id order by e.id desc limit 1) as state,
       (select coalesce(sum(r.cost_microusd), 0)::float8 from runs r where r.ticket_id = t.id) as cost
     from tickets t join projects p on p.id = t.project_id
     where $1 or t.status not in ('done', 'cancelled')
     order by p.slug, t.external_id`,
    [all],
  );
  if (rows.length === 0) {
    write("No tickets.\n");
    return;
  }
  write(
    table([
      ["PROJECT", "TICKET", "STATUS", "STAGE", "PHASE", "COST", "TITLE"],
      ...rows.map((row) => [
        row.slug,
        plain(row.external_id),
        row.status,
        row.current_stage ?? "-",
        row.state?.phase ?? "-",
        `$${(row.cost / 1e6).toFixed(2)}`,
        plain(row.title).slice(0, 60),
      ]),
    ]),
  );
}

async function show({ pool, write }: CommandEnvironment, reference: string): Promise<void> {
  const ticket = await findTicket(pool, reference);
  const history = await new TicketStore({
    pool,
    configFor: () => Promise.reject(new Error("unused")),
  }).history(ticket.id);
  const state = history.at(-1)?.state;
  write(`${ticket.project}/${plain(ticket.externalId)}: ${plain(ticket.title)}\n`);
  write(`status: ${ticket.status}${state?.phase ? `, ${state.stage} (${state.phase})` : ""}\n`);
  if (state?.reason) write(`reason: ${plain(state.reason)}\n`);
  if (state?.phase === "question") {
    for (const [index, { question, options, assumption }] of (state.questions ?? []).entries()) {
      write(`question ${index + 1}: ${plain(question)}\n`);
      for (const option of options) write(`  - ${plain(option)}\n`);
      if (assumption !== undefined) write(`  without an answer: ${plain(assumption)}\n`);
    }
  }
  const change = history.flatMap(({ event }) =>
    event.type === "change.published" && event.change ? [event.change.url] : [],
  );
  if (change.length > 0) write(`change: ${plain(change.at(-1) as string)}\n`);

  const { rows: runs } = await pool.query(
    `select stage, attempt, status, model, input_tokens::float8 as input, output_tokens::float8 as output,
       cost_microusd::float8 as cost, error,
       extract(epoch from coalesce(finished_at, now()) - started_at)::float8 as seconds
     from runs where ticket_id = $1 order by created_at`,
    [ticket.id],
  );
  if (runs.length > 0) {
    write("\n");
    write(
      table([
        ["STAGE", "RUN", "STATUS", "TIME", "MODEL", "TOKENS IN", "OUT", "COST", "ERROR"],
        ...runs.map((run) => [
          run.stage,
          String(run.attempt),
          run.status,
          duration(run.seconds),
          run.model ?? "-",
          String(run.input),
          String(run.output),
          `$${(run.cost / 1e6).toFixed(2)}`,
          plain(run.error ?? "").slice(0, 100),
        ]),
      ]),
    );
  }
  write("\n");
  write(
    table(
      history.map((event) => [
        event.createdAt.toISOString(),
        event.type,
        event.stage ?? "-",
        plain(event.actorId ?? event.actorType),
        event.ignored ? `(ignored: ${plain(event.ignored)})` : "",
      ]),
    ),
  );
}

/** Like `plain`, for text of several lines. */
function block(text: string): string {
  return text.trim().split("\n").map(plain).join("\n          ");
}

function describeEvent(event: AgentEvent): string | undefined {
  switch (event.type) {
    case "message":
    case "log":
      return block(event.text);
    case "tool":
      return `[${plain(event.name)}] ${plain(JSON.stringify(event.input) ?? "").slice(0, 300)}`;
    case "result":
      return `${event.outcome}: ${block(event.summary)}`;
    case "usage":
      return undefined; // `show` has it
  }
}

async function logs(
  { pool, write, logs, agent }: CommandEnvironment,
  reference: string,
  options: { run?: string | undefined; stage?: string | undefined; raw: boolean },
): Promise<void> {
  if (options.run !== undefined && !/^[1-9]\d{0,5}$/.test(options.run)) {
    throw new UsageError("--run needs a number, as `nightmill show` lists them");
  }
  const ticket = await findTicket(pool, reference);
  const { rows } = await pool.query<{
    stage: string;
    attempt: number;
    agent: string | null;
    location: string | null;
  }>(
    `select stage, attempt, agent_runtime as agent, log_uri as location from runs
     where ticket_id = $1 and ($2::int is null or attempt = $2) and ($3::text is null or stage = $3)
     order by created_at desc limit 1`,
    [ticket.id, options.run ?? null, options.stage ?? null],
  );
  const run = rows[0];
  if (run === undefined) throw new UsageError("there is no such run");
  const name = `run ${run.attempt} of ${run.stage}`;
  if (run.location === null) throw new UsageError(`${name} has no log`);
  const lines = await logs.read(run.location);
  if (lines === undefined) throw new UsageError(`the log of ${name} was deleted`);

  if (options.raw) {
    for await (const line of lines) {
      const json = JSON.stringify(line).replace(
        /[\u007f-\u009f]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
      write(`${json}\n`);
    }
    return;
  }
  const runtime = run.agent === null ? undefined : await agent(run.agent);
  write(`${ticket.project}/${plain(ticket.externalId)}, ${name}\n\n`);
  for await (const { time, stream, line } of lines) {
    const texts =
      stream === "stdout" && runtime !== undefined
        ? runtime.parseLine(line).map(describeEvent)
        : [stream === "stdout" ? plain(line) : `${stream}: ${plain(line)}`];
    for (const text of texts) {
      if (text) write(`${plain(time).slice(11, 19)}  ${text}\n`);
    }
  }
}

async function act(
  { pool, configFor, write }: CommandEnvironment,
  reference: string,
  event: (stage: string, before: TicketState) => TicketEvent,
): Promise<void> {
  const ticket = await findTicket(pool, reference);
  const store = new TicketStore({ pool, configFor });
  const before = await store.state(ticket.id);
  const { state, ignored } = await store.submit(ticket.id, event(before.stage ?? "", before), {
    type: "user",
    id: "cli",
  });
  if (ignored !== undefined) throw new UsageError(`nothing done: ${ignored}`);
  write(
    `${ticket.project}/${plain(ticket.externalId)} is ${state.status}${state.phase ? `: ${state.stage} (${state.phase})` : ""}\n`,
  );
}

async function tasks({ pool, configFor, write }: CommandEnvironment): Promise<void> {
  const { rows: projects } = await pool.query<{ id: string; slug: string }>(
    "select id, slug from projects order by slug",
  );
  const lines: string[][] = [];
  for (const { id, slug } of projects) {
    // One that is no longer configured has no tasks.
    const config = await configFor(id).catch(() => undefined);
    for (const { name, on } of config?.tasks ?? []) {
      const { rows } = await pool.query<{ last: string; status: string }>(
        `select external_id as last, status from tickets
         where project_id = $1 and task = $2 order by created_at desc, id limit 1`,
        [id, name],
      );
      const next = (on.type === "schedule" && nextTime(on, new Date())?.toISOString()) || "-";
      const last = rows[0] ? `${rows[0].last} (${rows[0].status})` : "-";
      lines.push([`${slug}/${name}`, describeTrigger(on), next, last]);
    }
  }
  if (lines.length === 0) return write("No tasks.\n");
  write(table([["TASK", "STARTS ON", "NEXT", "LAST TICKET"], ...lines]));
}

async function startTask(
  { pool, configFor, write }: CommandEnvironment,
  reference: string,
): Promise<void> {
  const [slug, name, ...rest] = reference.split("/");
  if (!slug || !name || rest.length > 0)
    throw new UsageError("use: nightmill start <project>/<task>");
  const { rows } = await pool.query<{ id: string; orgId: string }>(
    `select id, org_id as "orgId" from projects where slug = $1`,
    [slug],
  );
  const project = rows[0];
  if (project === undefined) throw new UsageError(`no project ${slug}`);
  const task = (await configFor(project.id)).tasks.find((candidate) => candidate.name === name);
  if (task === undefined) throw new UsageError(`${slug} has no task ${name}`);
  if (task.on.type === "pull-request") {
    throw new UsageError(`${slug}/${name} needs a pull request to work on; it starts by itself`);
  }
  const result = await new TicketStore({ pool, configFor }).startTask(
    { orgId: project.orgId, projectId: project.id, task },
    { type: "user", id: "cli" },
  );
  if (!result.started) throw new UsageError(`${slug}: not started, ${result.reason}`);
  write(`started ${slug}/${result.externalId}\n`);
}

/** Runs `nightmill user …`. */
export async function runUserCommand(
  args: string[],
  {
    pool,
    write,
    roles = new RoleCatalog(),
  }: Pick<CommandEnvironment, "pool" | "write"> & { roles?: RoleCatalog },
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: { name: { type: "string" }, role: { type: "string" } },
    allowPositionals: true,
  });
  const [command, email, ...rest] = positionals;
  const roleOf = (text: string | undefined): string => {
    if (text !== undefined && roles.has(text)) return text;
    throw new UsageError(`which role? One of ${Object.keys(roles.roles).join(", ")}`);
  };
  const accounts = new Accounts(pool, roles);
  const password = (text: string) =>
    write(`password of ${email}, shown only now: ${text}\nKeep it in a password manager.\n`);
  try {
    if (command === "list") {
      const rows = (await accounts.list()).map(({ email, name, roles, local, lastSeenAt }) => [
        plain(email),
        plain(name),
        roles.join(", ") || "-",
        local ? "password" : "provider",
        lastSeenAt?.toISOString() ?? "-",
      ]);
      return write(
        rows.length === 0
          ? "No accounts.\n"
          : table([["EMAIL", "NAME", "ROLE", "LOGIN", "LAST SEEN"], ...rows]),
      );
    }
    if (command === "role" && email !== undefined && rest.length === 1) {
      const role = roleOf(rest[0]);
      await accounts.setRole(email, role);
      return write(`${email} is ${role} now\n`);
    }
    if (email === undefined || rest.length > 0) {
      throw new UsageError(
        "use: nightmill user add|password|remove <email>, user role <email> <role>, or user list",
      );
    }
    switch (command) {
      case "add":
        return password(await accounts.add(email, values.name, roleOf(values.role ?? "admin")));
      case "password":
        return password(await accounts.resetPassword(email));
      case "remove":
        await accounts.remove(email);
        return write(`${email} has no access any more\n`);
      default:
        throw new UsageError(`unknown command user ${command}`);
    }
  } catch (error) {
    if (error instanceof AccountError) throw new UsageError(error.message);
    throw error;
  }
}

/** Runs a command that works on the tickets in the database. */
export async function runTicketCommand(args: string[], env: CommandEnvironment): Promise<void> {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      all: { type: "boolean", default: false },
      raw: { type: "boolean", default: false },
      run: { type: "string" },
      stage: { type: "string" },
    },
    allowPositionals: true,
  });
  const [ticket, ...reason] = positionals;
  if (command === "status") return status(env, values.all);
  if (command === "tasks") return tasks(env);
  if (command === "start") return startTask(env, ticket ?? "");
  if (ticket === undefined) throw new UsageError(`which ticket? nightmill ${command} <ticket>`);
  switch (command) {
    case "show":
      return show(env, ticket);
    case "logs":
      return logs(env, ticket, values);
    case "approve":
      return act(env, ticket, (stage) => ({
        type: "gate.decided",
        stage,
        decision: "approved",
        // Nobody in particular: an approval stage of four eyes takes it from accounts only.
        feedback: [],
      }));
    // `reject` is its name from before 1.0, as the web interface and the client say it now.
    case "request-changes":
    case "reject": {
      const body = reason.join(" ").trim();
      if (body === "") {
        throw new UsageError("say what to change: nightmill request-changes <ticket> <what>");
      }
      return act(env, ticket, (stage) => ({
        type: "gate.decided",
        stage,
        decision: "rejected",
        feedback: [{ author: "operator", body }],
      }));
    }
    case "answer": {
      const body = reason.join(" ").trim();
      if (body === "") throw new UsageError("say what: nightmill answer <ticket> <answers>");
      return act(env, ticket, (stage, before) => ({
        type: "questions.answered",
        stage,
        attempt: before.attempt,
        answers: [{ author: "operator", body: `Answers to your questions: ${body}` }],
      }));
    }
    case "retry":
      return act(env, ticket, () => ({ type: "ticket.retried" }));
    case "cancel":
      return act(env, ticket, () => ({ type: "ticket.cancelled" }));
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}
