import { parseArgs } from "node:util";
import type { FactoryConfig, TicketEvent } from "@nightmill/core";
import { TicketStore } from "@nightmill/server";
import type { Pool } from "pg";

export const USAGE = `usage: nightmill <command>

  status [--all]            tickets in progress; with --all, finished ones too
  show <ticket>             a ticket's runs and history
  approve <ticket>          approve the stage the ticket waits at
  reject <ticket> <reason>  send the stage back with a comment
  retry <ticket>            run a blocked stage again
  cancel <ticket>           stop working on a ticket
  check                     check every project: access, factory.yaml, tickets
  validate <factory.yaml>   check a local file

<ticket> is the tracker's id, or <project>/<id> if several projects have it.
`;

/** A mistake of the user; shown without a stack trace. */
export class UsageError extends Error {}

export interface CommandEnvironment {
  pool: Pool;
  configFor: (projectId: string) => Promise<FactoryConfig>;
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
  const change = history.flatMap(({ event }) =>
    event.type === "change.published" && event.change ? [event.change.url] : [],
  );
  if (change.length > 0) write(`change: ${plain(change.at(-1) as string)}\n`);

  const { rows: runs } = await pool.query(
    `select stage, attempt, status, model, input_tokens::float8 as input, output_tokens::float8 as output,
       cost_microusd::float8 as cost, error from runs where ticket_id = $1 order by created_at`,
    [ticket.id],
  );
  if (runs.length > 0) {
    write("\n");
    write(
      table([
        ["STAGE", "RUN", "STATUS", "MODEL", "TOKENS IN", "OUT", "COST", "ERROR"],
        ...runs.map((run) => [
          run.stage,
          String(run.attempt),
          run.status,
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

async function act(
  { pool, configFor, write }: CommandEnvironment,
  reference: string,
  event: (stage: string) => TicketEvent,
): Promise<void> {
  const ticket = await findTicket(pool, reference);
  const store = new TicketStore({ pool, configFor });
  const before = await store.state(ticket.id);
  const { state, ignored } = await store.submit(ticket.id, event(before.stage ?? ""), {
    type: "user",
    id: "cli",
  });
  if (ignored !== undefined) throw new UsageError(`nothing done: ${ignored}`);
  write(
    `${ticket.project}/${plain(ticket.externalId)} is ${state.status}${state.phase ? `: ${state.stage} (${state.phase})` : ""}\n`,
  );
}

/** Runs a command that works on the tickets in the database. */
export async function runTicketCommand(args: string[], env: CommandEnvironment): Promise<void> {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    options: { all: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [ticket, ...reason] = positionals;
  if (command === "status") return status(env, values.all);
  if (ticket === undefined) throw new UsageError(`which ticket? nightmill ${command} <ticket>`);
  switch (command) {
    case "show":
      return show(env, ticket);
    case "approve":
      return act(env, ticket, (stage) => ({
        type: "gate.decided",
        stage,
        decision: "approved",
        feedback: [],
      }));
    case "reject": {
      const body = reason.join(" ").trim();
      if (body === "") throw new UsageError("say why: nightmill reject <ticket> <reason>");
      return act(env, ticket, (stage) => ({
        type: "gate.decided",
        stage,
        decision: "rejected",
        feedback: [{ author: "operator", body }],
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
