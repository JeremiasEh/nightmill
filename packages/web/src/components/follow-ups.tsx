import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  dismissFollowUp,
  type FollowUpView,
  followUpsQuery,
  startFollowUp,
  ticketFollowUpsQuery,
} from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button } from "./ui/button.js";

/** One proposal: what the agent wrote, and starting or dismissing it. */
function FollowUp({ followUp, origin }: { followUp: FollowUpView; origin?: boolean }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const done = () => client.invalidateQueries({ queryKey: ["follow-ups"] });
  const start = useMutation({ mutationFn: () => startFollowUp(followUp), onSuccess: done });
  const dismiss = useMutation({ mutationFn: () => dismissFollowUp(followUp), onSuccess: done });
  const problem = start.error ?? dismiss.error;
  return (
    <li className="space-y-1 p-3 text-sm">
      <button
        type="button"
        className="text-left font-medium hover:underline"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {followUp.title}
      </button>
      {origin && (
        <p className="text-muted-foreground text-xs">
          Proposed on{" "}
          <Link
            to="/tickets/$id"
            params={{ id: followUp.ticketId }}
            className="underline underline-offset-4"
          >
            {followUp.project}/{followUp.ticket}
          </Link>{" "}
          {formatDateTime(followUp.createdAt)}
        </p>
      )}
      {open && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{followUp.body}</p>
      )}
      {followUp.status === "started" && followUp.startedTicketId && (
        <p className="text-muted-foreground text-xs">
          Started as{" "}
          <Link
            to="/tickets/$id"
            params={{ id: followUp.startedTicketId }}
            className="underline underline-offset-4"
          >
            {followUp.startedTicket}
          </Link>
          {followUp.decidedBy ? ` by ${followUp.decidedBy}` : ""}
        </p>
      )}
      {followUp.status === "dismissed" && (
        <p className="text-muted-foreground text-xs">
          Dismissed{followUp.decidedBy ? ` by ${followUp.decidedBy}` : ""}
        </p>
      )}
      {followUp.status === "proposed" && followUp.mayStart && (
        <div className="flex gap-2 pt-1">
          <Button disabled={start.isPending || dismiss.isPending} onClick={() => start.mutate()}>
            Start
          </Button>
          <Button
            variant="outline"
            disabled={start.isPending || dismiss.isPending}
            onClick={() => dismiss.mutate()}
          >
            Dismiss
          </Button>
        </div>
      )}
      {problem && <p className="text-destructive">{problem.message}</p>}
    </li>
  );
}

/** What the ticket's agents proposed; nothing if they proposed nothing. */
export function TicketFollowUps({ ticketId }: { ticketId: string }) {
  const followUps = useQuery(ticketFollowUpsQuery(ticketId)).data?.followUps ?? [];
  if (followUps.length === 0) return null;
  return (
    <section aria-labelledby="follow-ups-title">
      <h2 id="follow-ups-title" className="mb-1 font-medium">
        Follow-ups
      </h2>
      <p className="mb-2 text-muted-foreground text-xs">
        Work its agent noticed but left alone, as out of scope. Started, one becomes a ticket of its
        own.
      </p>
      <ul className="divide-y rounded-md border">
        {followUps.map((followUp) => (
          <FollowUp key={followUp.id} followUp={followUp} />
        ))}
      </ul>
    </section>
  );
}

/** Proposals the person may start, in all their projects; nothing if there are none. */
export function ProposedFollowUps({ title }: { title: React.ReactNode }) {
  const followUps = (useQuery(followUpsQuery).data?.followUps ?? []).filter(
    ({ mayStart }) => mayStart,
  );
  if (followUps.length === 0) return null;
  return (
    <section aria-labelledby="proposed-follow-ups">
      {title}
      <ul className="divide-y rounded-md border bg-card">
        {followUps.slice(0, 10).map((followUp) => (
          <FollowUp key={followUp.id} followUp={followUp} origin />
        ))}
      </ul>
    </section>
  );
}
