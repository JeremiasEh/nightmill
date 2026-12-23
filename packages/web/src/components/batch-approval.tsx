import type { TicketView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { actOn } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";

const COMMENT = "Approved together with other low-risk changes.";

/** Those one may approve together: low risk, published, waiting at a gate one may decide. */
export const approvableTogether = (tickets: readonly TicketView[]) =>
  tickets.filter(
    (ticket) =>
      ticket.status === "waiting" &&
      ticket.phase === "gate" &&
      ticket.may?.decide === true &&
      ticket.risk?.level === "low" &&
      ticket.change !== null,
  );

/**
 * Approves several low-risk changes at once, so that the people who decide
 * spend their time where the risk is. Each is decided as it stands, by stage
 * and attempt: one that moved on meanwhile is refused, not approved blindly.
 */
export function BatchApproval({ tickets }: { tickets: readonly TicketView[] }) {
  const client = useQueryClient();
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<{ title: string; error: string }[]>([]);
  const chosen = tickets.filter(({ id }) => !left.has(id));
  const approve = useMutation({
    mutationFn: async (some: readonly TicketView[]) => {
      const errors: { title: string; error: string }[] = [];
      for (const ticket of some) {
        try {
          await actOn(ticket.id, {
            type: "decision",
            stage: ticket.stage ?? "",
            attempt: ticket.attempt,
            decision: "approved",
            comment: COMMENT,
          });
        } catch (error) {
          errors.push({ title: ticket.title, error: (error as Error).message });
        }
      }
      return errors;
    },
    onSuccess: (errors) => setFailed(errors),
    onSettled: () => client.invalidateQueries({ queryKey: ["tickets"] }),
  });
  if (tickets.length < 2 && failed.length === 0) return null;
  return (
    <Card className="mb-4 max-w-4xl space-y-3 p-4 text-sm">
      <h2 className="font-medium">
        {tickets.length} low-risk {tickets.length === 1 ? "change waits" : "changes wait"} for you
      </h2>
      <p className="text-muted-foreground">
        Rated low risk, with a pull request. Approve them together, or open one to look at it first.
      </p>
      <ul className="space-y-1">
        {tickets.map((ticket) => (
          <li key={ticket.id}>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={!left.has(ticket.id)}
                onChange={(event) =>
                  setLeft((before) => {
                    const after = new Set(before);
                    if (event.target.checked) after.delete(ticket.id);
                    else after.add(ticket.id);
                    return after;
                  })
                }
              />
              <span className="min-w-0 break-words">
                {ticket.title} <span className="text-muted-foreground">· {ticket.project}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {failed.length > 0 && (
        <div role="alert" className="text-destructive">
          {failed.map(({ title, error }) => (
            <p key={title}>
              {title}: {error}
            </p>
          ))}
        </div>
      )}
      <Button
        disabled={chosen.length === 0 || approve.isPending}
        onClick={() => approve.mutate(chosen)}
      >
        {approve.isPending ? "Approving…" : `Approve ${chosen.length}`}
      </Button>
    </Card>
  );
}
