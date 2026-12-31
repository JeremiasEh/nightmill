import type { TicketView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { inboxQuery, snooze, snoozesQuery, wake } from "../lib/api.js";
import { formatAge, formatCost, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";
import { approvableTogether, BatchApproval } from "./batch-approval.js";
import { ChangeLinks } from "./change-links.js";
import { Message } from "./message.js";
import { RiskBadge, RiskReasons } from "./risk.js";
import { TicketStatus } from "./status.js";
import { TicketActions } from "./ticket-actions.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";

/** What a ticket waits for, in the order Needs you shows them. */
const GROUPS = [
  { name: "To decide", phases: ["gate", "manual"] },
  { name: "To answer", phases: ["question"] },
  { name: "Blocked", phases: ["blocked"] },
  { name: "Ready to merge", phases: ["merge"] },
] as const;
const groupOf = (ticket: TicketView) =>
  GROUPS.find(({ phases }) => (phases as readonly string[]).includes(ticket.phase ?? ""))?.name ??
  "Waiting";

/** When "later" is: in an hour, tomorrow at 9, or next Monday at 9, local time. */
export function laterOf(choice: string, now = new Date()): Date | undefined {
  const at9 = (days: number) => {
    const date = new Date(now);
    date.setDate(date.getDate() + days);
    date.setHours(9, 0, 0, 0);
    return date;
  };
  if (choice === "hour") return new Date(now.getTime() + 3600_000);
  if (choice === "tomorrow") return at9(1);
  if (choice === "monday") return at9((8 - now.getDay()) % 7 || 7);
  return undefined;
}

/** Every ticket that waits for a decision, with what to decide right there. */
export function NeedsYou() {
  const { data, error } = useQuery(inboxQuery);
  const snoozes = useQuery(snoozesQuery).data?.snoozes;
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: snoozesQuery.queryKey });
  const aside = useMutation({
    mutationFn: ({ id, until }: { id: string; until: Date }) => snooze(id, until),
    onSettled: refresh,
  });
  const back = useMutation({ mutationFn: wake, onSettled: refresh });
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
  const all = [...waiting, ...gone].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  // Put aside only while it waits as it did then, and until the time.
  const untilOf = (ticket: TicketView) => {
    const found = snoozes?.find(
      ({ ticketId, since }) =>
        ticketId === ticket.id && Date.parse(since) === Date.parse(ticket.since),
    );
    return found !== undefined && Date.parse(found.until) > now ? found.until : undefined;
  };
  const tickets = all.filter((ticket) => held.has(ticket.id) || untilOf(ticket) === undefined);
  const putAside = all.filter((ticket) => !held.has(ticket.id) && untilOf(ticket) !== undefined);
  const groups = [...GROUPS.map(({ name }) => name), "Waiting"]
    // One someone is deciding on stays where it was, so that what they wrote stays too.
    .map((name) => ({
      name,
      tickets: tickets.filter((ticket) => groupOf(held.get(ticket.id) ?? ticket) === name),
    }))
    .filter((group) => group.tickets.length > 0);

  return (
    <>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {data?.more && <Message>There are more than these.</Message>}
      {data && tickets.length === 0 && (
        <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
          {putAside.length === 0
            ? "You are all caught up: nothing waits for a decision."
            : "You are caught up: the rest is put aside for later."}
        </p>
      )}
      {!data && !error && <Message>Loading…</Message>}
      <BatchApproval
        tickets={approvableTogether(
          waiting.filter(({ id }) => !held.has(id) && tickets.some((ticket) => ticket.id === id)),
        )}
      />
      {(aside.error ?? back.error) && (
        <Message error>{(aside.error ?? back.error)?.message}</Message>
      )}
      <div className="space-y-5">
        {groups.map((group) => (
          <section key={group.name} aria-label={group.name}>
            <h3 className="mb-2 font-medium text-sm">
              {group.name} <span className="text-muted-foreground">{group.tickets.length}</span>
            </h3>
            <ul className="space-y-3">
              {group.tickets.map((ticket) => (
                <li key={ticket.id}>
                  <Item
                    ticket={ticket}
                    now={now}
                    onStarted={(started) => hold(ticket, started)}
                    onLater={
                      ticket.phase === null
                        ? undefined
                        : (until) => aside.mutate({ id: ticket.id, until })
                    }
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {putAside.length > 0 && (
        <details className="mt-5 text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Put aside for later: {putAside.length}
          </summary>
          <ul aria-label="Put aside" className="mt-2 divide-y rounded-md border">
            {putAside.map((ticket) => (
              <li key={ticket.id} className="flex items-center justify-between gap-3 p-2">
                <span className="min-w-0">
                  <Link
                    to="/tickets/$id"
                    params={{ id: ticket.id }}
                    className="break-words hover:underline"
                  >
                    {ticket.title}
                  </Link>
                  <span className="block text-muted-foreground text-xs">
                    {groupOf(ticket)} · until {formatDateTime(untilOf(ticket) ?? "")}
                  </span>
                </span>
                <Button
                  variant="outline"
                  disabled={back.isPending}
                  onClick={() => back.mutate(ticket.id)}
                >
                  Show now
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** Puts a ticket aside: a choice of when it shows again. */
function Later({ title, onLater }: { title: string; onLater: (until: Date) => void }) {
  return (
    <select
      aria-label={`Put ${title} aside`}
      value=""
      onChange={(event) => {
        const until = laterOf(event.target.value);
        if (until) onLater(until);
      }}
      className="rounded-md border bg-card px-2 py-1 text-muted-foreground text-sm"
    >
      <option value="" disabled>
        Later…
      </option>
      <option value="hour">In an hour</option>
      <option value="tomorrow">Tomorrow morning</option>
      <option value="monday">Next Monday</option>
    </select>
  );
}

function Item({
  ticket,
  now,
  onStarted,
  onLater,
}: {
  ticket: TicketView;
  now: number;
  onStarted: (started: boolean) => void;
  onLater: ((until: Date) => void) | undefined;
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
      <div className="flex flex-wrap items-start justify-between gap-3">
        <TicketActions ticket={ticket} onStarted={onStarted} />
        {onLater && <Later title={ticket.title} onLater={onLater} />}
      </div>
    </Card>
  );
}
