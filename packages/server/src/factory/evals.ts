import { randomUUID } from "node:crypto";
import { type AgentStage, modelWithin, pipelineOf, type Replay } from "@nightmill/core";
import type { RunInput } from "@nightmill/db";
import type { GitMirror } from "@nightmill/git";
import type { Pool } from "pg";
import type { Actor, TicketStore } from "../engine/store.js";
import type { Project } from "./projects.js";
import { repoPath } from "./resolve.js";

/** What was asked for does not work; the message says why. */
export class EvalRefusedError extends Error {}

/** Each replay costs about as much as the original run. */
export const MAX_REPLAYS = 20;
const MODEL = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\/\S+$/;

export interface EvalInput {
  stage: string;
  /** `<provider>/<model>` or an alias from `factory.yaml`. Default: each run's own. */
  model?: string | undefined;
  /** A branch whose version of the stage's prompt is tried. Default: what each run was told. */
  promptRef?: string | undefined;
  /** One run, or the first runs of the last finished tickets. */
  runs: { id: string } | { last: number };
  /** Whether an agent reviews the results. */
  judge: boolean;
}

/**
 * The text of a ticket's runs is put together again as it was, with only the
 * instructions in the middle replaced.
 */
export const composePrompt = ({
  assignment,
  instructions,
  notes,
}: Pick<RunInput, "assignment" | "instructions" | "notes">) =>
  [assignment, instructions, notes]
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join("\n\n");

interface Candidate {
  run: string;
  ticket: string;
  externalId: string;
  task: string | null;
  stage: string;
  model: string;
  base: string;
  start: string;
}

const CANDIDATES = `
  select r.id as run, t.id as ticket, t.external_id as "externalId", t.task, r.stage, r.model,
    r.base_commit as base,
    (select f.base_commit from runs f where f.ticket_id = r.ticket_id and f.stage = r.stage
       and f.base_commit is not null order by f.attempt limit 1) as start
  from runs r join tickets t on t.id = r.ticket_id
  where t.project_id = $1 and t.replay is null and r.stage = $2 and r.status = 'succeeded'
    and r.input is not null and r.base_commit is not null and r.model is not null`;

export async function startEval(
  { pool, store, mirror }: { pool: Pool; store: TicketStore; mirror: GitMirror },
  project: Project,
  input: EvalInput,
  actor: Actor,
): Promise<{ eval: string; started: number }> {
  const { repo, scm, config } = project;
  const tasks = config.tasks.map(({ name }) => name);
  const stages = [null, ...tasks].flatMap((task) => pipelineOf(config, task).stages);
  const stage = stages.find(
    (candidate): candidate is AgentStage =>
      candidate.kind === "agent" && candidate.name === input.stage,
  );
  if (stage === undefined) throw new EvalRefusedError(`there is no agent stage \`${input.stage}\``);
  const model =
    input.model && Object.hasOwn(config.models, input.model)
      ? config.models[input.model]
      : input.model;
  if (model !== undefined && !MODEL.test(model)) {
    throw new EvalRefusedError(`\`${model}\` is neither \`<provider>/<model>\` nor an alias`);
  }
  if (model !== undefined && !modelWithin(model, project.modelLimits ?? [])) {
    throw new EvalRefusedError(`\`${model}\` is not among the models this project may use`);
  }

  await mirror.sync(repo, await scm.remote(repo));
  const { promptRef } = input;
  let instructions: string | undefined;
  if (promptRef !== undefined) {
    if (stage.prompt === undefined || !stage.prompt.startsWith("repo://")) {
      throw new EvalRefusedError(
        `the stage \`${stage.name}\` has no \`prompt\` file to try another of`,
      );
    }
    const head = await mirror.head(repo, promptRef).catch(() => undefined);
    if (head === undefined) throw new EvalRefusedError(`there is no branch \`${promptRef}\``);
    instructions = await mirror.readFile(repo, head, repoPath(stage.prompt));
    if (instructions === undefined) {
      throw new EvalRefusedError(`${stage.prompt} does not exist on \`${promptRef}\``);
    }
  }

  const { runs } = input;
  const single = "id" in runs;
  const { rows } = await pool.query<Candidate>(
    single
      ? `${CANDIDATES} and r.id = $3`
      : `${CANDIDATES} and r.attempt = 1 and t.status = 'done' order by r.finished_at desc limit $3`,
    [project.id, stage.name, single ? runs.id : MAX_REPLAYS * 2],
  );
  const usable: Candidate[] = [];
  for (const row of rows) {
    if (usable.length >= (single ? 1 : runs.last)) break;
    const here = await Promise.all([row.base, row.start].map((sha) => mirror.hasCommit(repo, sha)));
    if (here.every(Boolean)) usable.push(row);
  }
  if (usable.length === 0) {
    throw new EvalRefusedError(
      single
        ? "this run cannot be repeated: it has not succeeded, its commit is gone, or it is from before nightmill kept what its agents were told"
        : `no finished ticket has a run of \`${stage.name}\` that can be repeated`,
    );
  }
  const id = randomUUID();
  const replays = usable.map(({ externalId, ...row }): { title: string; replay: Replay } => ({
    title: `${externalId} again with ${model ?? row.model}${promptRef === undefined ? "" : ` and the prompt of ${promptRef}`}`,
    replay: {
      ...row,
      eval: id,
      model: model ?? row.model,
      judge: input.judge,
      ...(promptRef === undefined ? {} : { promptRef }),
      ...(instructions === undefined ? {} : { instructions }),
    },
  }));
  await store.startReplays({ orgId: project.orgId, projectId: project.id, replays }, actor);
  return { eval: id, started: replays.length };
}

/** How a ticket's work was received. */
export type Outcome = "accepted" | "sent-back" | "cancelled" | "open";

export interface EvalItem {
  /** The replay's ticket. */
  id: string;
  status: "open" | "running" | "waiting" | "done" | "cancelled";
  /** Why it stopped, if not by succeeding. */
  reason: string | null;
  /** Null until its work is there. */
  size: { files: number; added: number; deleted: number } | null;
  seconds: number | null;
  costMicroUsd: number;
  reviewCostMicroUsd: number;
  /** Null without a review, or before it. */
  review: { approved: boolean; comments: number } | null;
  original: {
    run: string;
    ticket: string;
    externalId: string;
    title: string;
    model: string;
    outcome: Outcome;
    size: { files: number; added: number; deleted: number } | null;
    seconds: number | null;
    costMicroUsd: number;
  };
}

export interface Eval {
  id: string;
  project: string;
  stage: string;
  model: string;
  promptRef: string | null;
  createdAt: string;
  items: EvalItem[];
}

const size = (ticket: string, attempt: string) => `
  (select e.payload->'event'->'size' from ticket_events e
   where e.ticket_id = ${ticket} and e.type = 'change.published' and not e.payload ? 'ignored'
     and (e.payload->'event'->>'attempt')::int = ${attempt} order by e.id desc limit 1)`;

/** The latest comparisons, newest first. */
export async function readEvals(
  pool: Pool,
  filter: { orgIds: string[]; projectId?: string; id?: string; limit?: number },
): Promise<Eval[]> {
  const { rows } = await pool.query<
    Omit<EvalItem, "original"> &
      Omit<Eval, "id" | "items" | "createdAt"> & {
        eval: string;
        at: Date;
        original: EvalItem["original"];
      }
  >(
    `with latest as (
       select t.replay->>'eval' as eval, min(t.created_at) as at from tickets t
       where t.org_id = any($1) and t.replay is not null
         and ($2::uuid is null or t.project_id = $2) and ($3::text is null or t.replay->>'eval' = $3)
       group by 1 order by 2 desc limit $4)
     select l.eval, l.at, p.slug as project, t.replay->>'stage' as stage,
       t.replay->>'model' as model, t.replay->>'promptRef' as "promptRef",
       t.id, t.status,
       (select e.payload->'state'->>'reason' from ticket_events e
        where e.ticket_id = t.id and e.payload ? 'state' order by e.id desc limit 1) as reason,
       (select e.payload->'event'->'size' from ticket_events e
        where e.ticket_id = t.id and e.type = 'change.published' order by e.id desc limit 1) as size,
       mine.seconds, mine.cost as "costMicroUsd", mine."reviewCost" as "reviewCostMicroUsd",
       (select jsonb_build_object('approved', e.payload->'event'->'review'->'approved',
          'comments', jsonb_array_length(e.payload->'event'->'review'->'feedback'))
        from ticket_events e where e.ticket_id = t.id and e.type = 'run.succeeded'
          and e.payload->'event' ? 'review' order by e.id desc limit 1) as review,
       jsonb_build_object('run', o.id, 'ticket', ot.id, 'externalId', ot.external_id,
         'title', ot.title, 'model', o.model, 'costMicroUsd', o.cost_microusd,
         'seconds', extract(epoch from o.finished_at - o.started_at),
         'size', ${size("ot.id", "o.attempt")},
         'outcome', case
           when exists (select 1 from runs later where later.ticket_id = ot.id
             and later.stage = o.stage and later.attempt > o.attempt) then 'sent-back'
           when ot.status = 'done' then 'accepted'
           when ot.status = 'cancelled' then 'cancelled' else 'open' end) as original
     from latest l
     join tickets t on t.replay->>'eval' = l.eval
     join projects p on p.id = t.project_id
     join runs o on o.id = (t.replay->>'run')::uuid
     join tickets ot on ot.id = o.ticket_id
     cross join lateral (
       select coalesce(sum(r.cost_microusd) filter (where r.stage = t.replay->>'stage'), 0)::float8 as cost,
         coalesce(sum(r.cost_microusd) filter (where r.stage <> t.replay->>'stage'), 0)::float8 as "reviewCost",
         max(extract(epoch from r.finished_at - r.started_at))
           filter (where r.stage = t.replay->>'stage')::float8 as seconds
       from runs r where r.ticket_id = t.id) mine
     where t.org_id = any($1)
     order by l.at desc, l.eval, t.created_at, t.id`,
    [filter.orgIds, filter.projectId ?? null, filter.id ?? null, filter.limit ?? 20],
  );
  const evals = new Map<string, Eval>();
  for (const { eval: id, at, project, stage, model, promptRef, ...item } of rows) {
    let entry = evals.get(id);
    if (entry === undefined) {
      entry = { id, project, stage, model, promptRef, createdAt: at.toISOString(), items: [] };
      evals.set(id, entry);
    }
    entry.items.push(item);
  }
  return [...evals.values()];
}

const usd = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(2)}`;
const time = (seconds: number | null) =>
  seconds === null ? "–" : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;

/** The comparison in Markdown, for the pull request that changes the prompt. */
export function evalReport({ stage, model, promptRef, items }: Eval, publicUrl?: string): string {
  const name = ({ original: { externalId, ticket } }: EvalItem) =>
    publicUrl ? `[${externalId}](${new URL(`/tickets/${ticket}`, publicUrl)})` : externalId;
  const result = ({ id, status, reason, review }: EvalItem) => {
    const text =
      status !== "done"
        ? "failed"
        : review === null
          ? (reason ?? "done")
          : review.approved
            ? "approved"
            : "changes requested";
    const line = text.split("\n")[0]?.replaceAll("|", "\\|") ?? "";
    return publicUrl ? `[${line}](${new URL(`/tickets/${id}`, publicUrl)})` : line;
  };
  const outcomes: Record<Outcome, string> = {
    accepted: "accepted",
    "sent-back": "sent back",
    cancelled: "cancelled",
    open: "open",
  };
  return [
    `nightmill repeated ${items.length} ${items.length === 1 ? "run" : "runs"} of \`${stage}\` with the prompt of \`${promptRef}\` and ${model}.`,
    "",
    "| Ticket | Before | Agent review now | Cost before → now | Time before → now |",
    "| --- | --- | --- | --- | --- |",
    ...items.map((item) => {
      const { original, costMicroUsd, seconds } = item;
      return `| ${name(item)} | ${outcomes[original.outcome]} | ${result(item)} | ${usd(original.costMicroUsd)} → ${usd(costMicroUsd)} | ${time(original.seconds)} → ${time(seconds)} |`;
    }),
    "",
    "A few runs show a direction, not a proof: the same run can turn out differently the next time.",
  ].join("\n");
}

/** How the work of a stage was received, by the model and the instructions of its first run. */
export interface Quality {
  project: string;
  stage: string;
  model: string;
  /** Tells versions of the instructions apart; null from before nightmill kept them. */
  instructions: string | null;
  /** Finished tickets that had this stage. */
  tickets: number;
  /** Of those: done with the first result, without being sent back. */
  accepted: number;
  cancelled: number;
  /** Results per ticket, 1 being the first. */
  rounds: number;
  /** Per ticket, with retries and agent reviews. */
  costMicroUsd: number;
  seconds: number;
}

export async function readQuality(pool: Pool, orgIds: string[]): Promise<Quality[]> {
  const { rows } = await pool.query<Quality>(
    `with firsts as (
       select distinct on (r.ticket_id, r.stage) p.slug as project, r.ticket_id, r.stage, r.model,
         left(md5(r.input->>'instructions'), 7) as instructions, t.status
       from runs r join tickets t on t.id = r.ticket_id join projects p on p.id = t.project_id
       where t.org_id = any($1) and t.replay is null and t.status in ('done', 'cancelled')
         and r.model is not null and r.started_at is not null and r.stage not like '%.%'
         and t.updated_at > now() - interval '90 days'
       order by r.ticket_id, r.stage, r.attempt)
     select f.project, f.stage, f.model, f.instructions, count(*)::int as tickets,
       (count(*) filter (where f.status = 'done' and s.results <= 1))::int as accepted,
       (count(*) filter (where f.status = 'cancelled'))::int as cancelled,
       avg(greatest(s.results, 1))::float8 as rounds,
       avg(s.cost)::float8 as "costMicroUsd", avg(s.seconds)::float8 as seconds
     from firsts f cross join lateral (
       select count(*) filter (where r.stage = f.stage and r.status = 'succeeded') as results,
         coalesce(sum(r.cost_microusd), 0) as cost,
         coalesce(sum(extract(epoch from r.finished_at - r.started_at)), 0) as seconds
       from runs r where r.ticket_id = f.ticket_id and r.stage in (f.stage, f.stage || '.review', f.stage || '.risk')) s
     group by 1, 2, 3, 4 order by 1, 2, tickets desc, 3, 4`,
    [orgIds],
  );
  return rows;
}
