import type { TicketView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { TicketStatus } from "../components/status.js";
import { Card } from "../components/ui/card.js";
import { projectsQuery, ticketsQuery } from "../lib/api.js";
import { formatAge, formatCost, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

const COLUMNS: { title: string; status: TicketView["status"][]; empty: string }[] = [
  { title: "Waiting for you", status: ["waiting"], empty: "Nothing needs you." },
  { title: "In progress", status: ["running"], empty: "No agent is working." },
  { title: "Not started", status: ["open"], empty: "Nothing waits to start." },
  { title: "Recently finished", status: ["done", "cancelled"], empty: "Nothing finished yet." },
];
const ACTIVE_LIMIT = 200;
const FINISHED_LIMIT = 20;

const route = getRouteApi("/board");

export function BoardPage() {
  const { project } = route.useSearch();
  const navigate = route.useNavigate();
  const projects = useQuery(projectsQuery);
  const active = useQuery(
    ticketsQuery({ project, status: "open,running,waiting", limit: ACTIVE_LIMIT }),
  );
  const finished = useQuery(
    ticketsQuery({ project, status: "done,cancelled", limit: FINISHED_LIMIT }),
  );
  const now = useNow(30_000);

  const all = projects.data?.projects ?? [];
  const selected = all.filter(({ slug }) => project === undefined || slug === project);
  const cost = selected.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0);
  const error = active.error ?? finished.error ?? projects.error;
  const ended = finished.data?.tickets ?? [];
  // A ticket that has just finished can be in both answers.
  const ids = new Set(ended.map(({ id }) => id));
  const tickets = [...(active.data?.tickets ?? []).filter(({ id }) => !ids.has(id)), ...ended];
  // On the cards, the project by its name, and only if the board shows several.
  const names = new Map(all.map(({ slug, name }) => [slug, name]));
  const projectOf = (slug: string) => (project === undefined ? (names.get(slug) ?? slug) : null);

  return (
    <>
      <PageHeader
        title="Tickets"
        description="Every ticket, from waiting for a decision to finished. Open one to see what happened and decide."
        docs="web.md#tickets"
        actions={
          projects.data && (
            <Link
              to="/costs"
              className="text-muted-foreground text-sm underline-offset-4 hover:text-foreground hover:underline"
            >
              {formatCost(cost)} spent in all
            </Link>
          )
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="flex items-center gap-2 text-sm">
          Project
          <select
            value={project ?? ""}
            onChange={({ target }) =>
              navigate({ search: target.value === "" ? {} : { project: target.value } })
            }
            className="h-9 rounded-md border bg-card px-2"
          >
            <option value="">All</option>
            {/* Keeps the choice visible if the project is gone, or not loaded yet. */}
            {project !== undefined && selected.length === 0 && (
              <option value={project}>{project}</option>
            )}
            {all.map(({ slug, name, removed }) => (
              <option key={slug} value={slug}>
                {removed ? `${name} (removed)` : name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <Message error>Cannot load everything: {error.message}</Message>}
      {selected
        .filter(({ problem, removed }) => problem && !removed)
        .map(({ slug, name, problem }) => (
          <Message key={slug} error>
            nightmill cannot read the tickets of {name} since{" "}
            {formatDateTime(problem?.since as string)}
            {problem?.reason ? `: ${problem.reason}` : "; an administrator sees why."} New tickets
            appear once it can again.
          </Message>
        ))}
      {active.data?.more && (
        <Message>Only the {ACTIVE_LIMIT} active tickets that changed last are shown.</Message>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {COLUMNS.map(({ title, status, empty }) => {
          const source = status.includes("done") ? finished : active;
          const column = tickets.filter((ticket) => status.includes(ticket.status));
          return (
            <section key={title} aria-label={title} className="min-w-0">
              <h2 className="mb-2 font-medium text-muted-foreground text-sm">
                {title}
                {source.data && column.length > 0 && ` · ${column.length}`}
                {source === finished && finished.data?.more && "+"}
              </h2>
              <ul className="space-y-2">
                {column.map((ticket) => (
                  <li key={ticket.id}>
                    <TicketCard ticket={ticket} project={projectOf(ticket.project)} now={now} />
                  </li>
                ))}
              </ul>
              {column.length === 0 && (
                <p className="rounded-lg border border-dashed p-4 text-muted-foreground text-sm">
                  {source.data ? empty : source.isError ? "Not available." : "Loading…"}
                </p>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}

function TicketCard({
  ticket,
  project,
  now,
}: {
  ticket: TicketView;
  /** Left out when the board shows one project. */
  project: string | null;
  now: number;
}) {
  return (
    <Link to="/tickets/$id" params={{ id: ticket.id }} className="block rounded-lg">
      <Card className="space-y-2 p-3 hover:border-primary/50">
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-words font-medium text-sm">{ticket.title}</span>
          <TicketStatus ticket={ticket} />
        </div>
        {ticket.reason && (
          <p className="line-clamp-2 break-words text-muted-foreground text-xs">{ticket.reason}</p>
        )}
        <p className="flex flex-wrap gap-x-2 text-muted-foreground text-xs">
          <span className="font-mono">{ticket.externalId}</span>
          {project !== null && <span>· {project}</span>}
          {ticket.stage && (
            <span>
              · {ticket.stage}
              {ticket.environment && ` → ${ticket.environment}`}
            </span>
          )}
          <span>· {formatCost(ticket.costMicroUsd)}</span>
          <span>· {formatAge(ticket.since, now)}</span>
        </p>
      </Card>
    </Link>
  );
}
