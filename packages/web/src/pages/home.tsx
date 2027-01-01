import type { TicketView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { ProposedFollowUps } from "../components/follow-ups.js";
import { Message } from "../components/message.js";
import { NeedsYou } from "../components/needs-you.js";
import { PageHeader } from "../components/page-header.js";
import { TicketStatus } from "../components/status.js";
import { Card } from "../components/ui/card.js";
import { costsQuery, inboxQuery, projectsQuery, sessionQuery, ticketsQuery } from "../lib/api.js";
import { formatAge, formatCost, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

const SHOWN = 6;
/** Finished tickets counted for the week; more show as "200+". */
const COUNTED = 200;
const WEEK_MS = 7 * 86_400_000;

/**
 * Where everyone starts: what waits for them first, then what the agents are
 * doing and what they finished, and what it costs this month.
 */
export function HomePage() {
  const session = useQuery(sessionQuery).data;
  const waiting = useQuery(inboxQuery).data;
  const running = useQuery(ticketsQuery({ status: "running", limit: 200 })).data;
  const finished = useQuery(ticketsQuery({ status: "done,cancelled", limit: COUNTED }));
  const projects = useQuery(projectsQuery).data?.projects ?? [];
  const costs = useQuery(costsQuery("month"));
  const now = useNow(30_000);

  const decisions = waiting?.tickets.filter(({ status }) => status === "waiting").length;
  const recent = finished.data?.tickets ?? [];
  const done = recent.filter(
    ({ status, updatedAt }) => status === "done" && now - Date.parse(updatedAt) < WEEK_MS,
  ).length;
  // All that were fetched finished this week, and there are more: at least that many.
  const doneShown = finished.data?.more && done === recent.length ? `${done}+` : done;
  const spent = costs.data?.costs.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0);
  const first = session?.user.name.split(/\s+/)[0];
  // Administrators see every project; everyone else the projects they are members of.
  const scope =
    session === undefined
      ? undefined
      : session?.role === "admin"
        ? "all projects"
        : "your projects";

  return (
    <>
      <PageHeader
        title={first ? `Hello, ${first}` : "Home"}
        tabTitle="Home"
        description={
          decisions === undefined
            ? "What needs you, and what the agents are doing."
            : decisions === 0
              ? "Nothing needs you right now. Here is what the agents are doing."
              : `${decisions} ${decisions === 1 ? "ticket waits" : "tickets wait"} for your decision.`
        }
      />

      {projects
        .filter(({ problem, removed }) => problem && !removed)
        .map(({ slug, name, problem }) => (
          <Message key={slug} error>
            nightmill cannot read the tickets of {name} since{" "}
            {formatDateTime(problem?.since as string)}
            {problem?.reason ? `: ${problem.reason}` : "; an administrator sees why."}
          </Message>
        ))}

      <ul aria-label="At a glance" className="mb-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Waiting for you" value={decisions} to="#needs-you" accent={!!decisions} />
        <Stat label="Agents at work" scope={scope} value={running?.tickets.length} to="/board" />
        <Stat
          label="Finished this week"
          scope={scope}
          value={finished.data ? doneShown : undefined}
          to="/board"
        />
        <Stat
          label="Spent this month"
          scope={scope}
          value={spent === undefined ? undefined : formatCost(spent)}
          to="/costs"
          unavailable={costs.isError}
        />
      </ul>

      <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <section aria-labelledby="needs-you" className="min-w-0">
          <SectionTitle id="needs-you">Needs you</SectionTitle>
          <NeedsYou />
        </section>
        <div className="space-y-8">
          <ProposedFollowUps
            title={<SectionTitle id="proposed-follow-ups">Proposed follow-ups</SectionTitle>}
          />
          <TicketList
            title="In progress"
            tickets={running?.tickets}
            empty="No agent is working right now."
            now={now}
          />
          <TicketList
            title="Recently finished"
            tickets={finished.data?.tickets}
            empty="Nothing finished yet."
            now={now}
          />
        </div>
      </div>
    </>
  );
}

function SectionTitle({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2
      id={id}
      className="mb-3 font-mono text-muted-foreground text-xs uppercase tracking-[0.08em]"
    >
      {children}
    </h2>
  );
}

function Stat({
  label,
  value,
  to,
  accent = false,
  unavailable = false,
  scope,
}: {
  label: string;
  /** What it counts: all projects (administrators) or the person's own. */
  scope?: string | undefined;
  value: number | string | undefined;
  to: "#needs-you" | "/board" | "/costs";
  accent?: boolean;
  unavailable?: boolean;
}) {
  const body = (
    <>
      <span className="block text-muted-foreground text-sm">
        {label}
        {scope && <span className="text-xs"> · {scope}</span>}
      </span>
      <span
        className={`mt-1 block font-semibold text-2xl tabular-nums ${accent ? "text-primary" : ""}`}
      >
        {value ?? (unavailable ? "–" : "…")}
      </span>
    </>
  );
  const box = "block rounded-lg border bg-card p-4 hover:border-primary/50";
  return (
    <li>
      {to.startsWith("#") ? (
        <a href={to} className={box}>
          {body}
        </a>
      ) : (
        <Link to={to as "/board" | "/costs"} className={box}>
          {body}
        </Link>
      )}
    </li>
  );
}

function TicketList({
  title,
  tickets,
  empty,
  now,
}: {
  title: string;
  tickets: TicketView[] | undefined;
  empty: string;
  now: number;
}) {
  const id = `home-${title.toLowerCase().replace(/\s+/g, "-")}`;
  const shown = (tickets ?? []).slice(0, SHOWN);
  return (
    <section aria-labelledby={id}>
      <div className="flex items-baseline justify-between">
        <SectionTitle id={id}>{title}</SectionTitle>
        <Link
          to="/board"
          className="inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
        >
          All tickets <ArrowRight aria-hidden="true" className="size-3" />
        </Link>
      </div>
      {tickets === undefined ? (
        <Message>Loading…</Message>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-muted-foreground text-sm">{empty}</p>
      ) : (
        <Card>
          <ul className="divide-y">
            {shown.map((ticket) => (
              <li key={ticket.id}>
                <Link
                  to="/tickets/$id"
                  params={{ id: ticket.id }}
                  className="block px-3 py-2.5 hover:bg-muted"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-words text-sm">{ticket.title}</span>
                    <TicketStatus ticket={ticket} />
                  </span>
                  <span className="mt-0.5 block text-muted-foreground text-xs">
                    {ticket.project}
                    {ticket.stage && ` · ${ticket.stage}`} · {formatAge(ticket.since, now)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
