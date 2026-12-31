import type { TicketView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { inboxQuery } from "../lib/api.js";
import { formatAge, formatCost } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";
import { approvableTogether, BatchApproval } from "./batch-approval.js";
import { ChangeLinks } from "./change-links.js";
import { Message } from "./message.js";
import { RiskBadge, RiskReasons } from "./risk.js";
import { TicketStatus } from "./status.js";
import { TicketActions } from "./ticket-actions.js";
import { Card } from "./ui/card.js";

/** Every ticket that waits for a decision, with what to decide right there. */
export function NeedsYou() {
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
      {error && <Message error>Not up to date: {error.message}</Message>}
      {data?.more && <Message>There are more than these.</Message>}
      {data && tickets.length === 0 && (
        <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
          You are all caught up: nothing waits for a decision.
        </p>
      )}
      {!data && !error && <Message>Loading…</Message>}
      <BatchApproval tickets={approvableTogether(waiting.filter(({ id }) => !held.has(id)))} />
      <ul className="space-y-3">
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
          <h3 className="min-w-0 break-words font-medium">
            <Link to="/tickets/$id" params={{ id: ticket.id }} className="hover:underline">
              {ticket.title}
            </Link>
          </h3>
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
          {change && <ChangeLinks change={change} />}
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
      {ticket.phase === "merge" && (
        <p className="text-sm">
          Every stage passed. Merge the pull request in the repository: the ticket is done once it
          is merged.
        </p>
      )}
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
