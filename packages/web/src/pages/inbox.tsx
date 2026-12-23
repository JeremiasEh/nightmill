import type { TicketView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { approvableTogether, BatchApproval } from "../components/batch-approval.js";
import { ExternalLink } from "../components/external-link.js";
import { Message } from "../components/message.js";
import { RiskBadge, RiskReasons } from "../components/risk.js";
import { TicketStatus } from "../components/status.js";
import { TicketActions } from "../components/ticket-actions.js";
import { Card } from "../components/ui/card.js";
import { inboxQuery } from "../lib/api.js";
import { formatAge, formatCost } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

export function InboxPage() {
  const { data, error } = useQuery(inboxQuery);
  const now = useNow(30_000);
  // Tickets someone is deciding on stay, so that a comment is not lost if they move on.
  const [held, setHeld] = useState<ReadonlyMap<string, TicketView>>(new Map());
  const hold = (ticket: TicketView, started: boolean) =>
    setHeld((before) => {
      const after = new Map(before);
      if (started) after.set(ticket.id, ticket);
      else after.delete(ticket.id);
      return after;
    });

  const current = new Map((data?.tickets ?? []).map((ticket) => [ticket.id, ticket]));
  const waiting = [...current.values()].filter(({ status }) => status === "waiting");
  const listed = new Set(waiting.map(({ id }) => id));
  const gone = [...held.values()]
    .filter(({ id }) => !listed.has(id))
    // No longer in the answer: it waits no more, whatever it does now.
    .map((ticket) => current.get(ticket.id) ?? { ...ticket, phase: null });
  const tickets = [...waiting, ...gone].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));

  return (
    <>
      <title>{`Inbox${waiting.length > 0 ? ` (${waiting.length})` : ""} · nightmill`}</title>
      <h1 className="mb-4 font-semibold text-xl">Inbox</h1>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {data?.more && <Message>There are more than these.</Message>}
      {data && tickets.length === 0 && <Message>Nothing waits for you.</Message>}
      {!data && !error && <Message>Loading…</Message>}
      <BatchApproval tickets={approvableTogether(waiting.filter(({ id }) => !held.has(id)))} />
      <ul className="max-w-4xl space-y-3">
        {tickets.map((ticket) => (
          <li key={ticket.id}>
            <Item ticket={ticket} now={now} onStarted={(started) => hold(ticket, started)} />
          </li>
        ))}
      </ul>
    </>
  );
}

function Item({
  ticket,
  now,
  onStarted,
}: {
  ticket: TicketView;
  now: number;
  onStarted: (started: boolean) => void;
}) {
  const { change, summary, reason, risk } = ticket;
  return (
    <Card className="space-y-3 p-4">
      <div>
        <div className="flex items-start justify-between gap-3">
          <h2 className="min-w-0 break-words font-medium">
            <Link to="/tickets/$id" params={{ id: ticket.id }} className="hover:underline">
              {ticket.title}
            </Link>
          </h2>
          <div className="flex shrink-0 gap-2">
            {risk && <RiskBadge risk={risk} />}
            {ticket.phase && <TicketStatus ticket={ticket} />}
          </div>
        </div>
        <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-sm">
          <span>{ticket.project}</span>
          {ticket.stage && (
            <span>
              Stage: {ticket.stage}
              {ticket.environment && ` → ${ticket.environment}`}
            </span>
          )}
          {change && <ExternalLink href={change.url}>Pull request #{change.id}</ExternalLink>}
          {change && (
            <Link
              to="/tickets/$id/review"
              params={{ id: ticket.id }}
              className="text-primary underline underline-offset-4"
            >
              Review the changes
            </Link>
          )}
          <span>{formatCost(ticket.costMicroUsd)}</span>
          <span>{formatAge(ticket.since, now)}</span>
        </p>
      </div>
      {reason && <p className="whitespace-pre-wrap break-words text-sm">{reason}</p>}
      {risk && <RiskReasons risk={risk} />}
      {summary && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">What the agent did</summary>
          <p className="mt-2 whitespace-pre-wrap break-words">{summary}</p>
        </details>
      )}
      <TicketActions ticket={ticket} onStarted={onStarted} />
    </Card>
  );
}
