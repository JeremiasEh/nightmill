import type { TicketDetailView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { sessionQuery } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { roleIn } from "../lib/roles.js";
import { useTicketAction } from "../lib/use-ticket-action.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Textarea } from "./ui/textarea.js";

/**
 * Whether the ticket's merged change failed afterwards: reverted, or reported
 * by a person. Reviewers report one; administrators say when one was none.
 */
export function ChangeFailure({
  ticket,
  part,
}: {
  ticket: TicketDetailView;
  /** `notice`: a failure that was found or reported; `report`: the way to report one. */
  part: "notice" | "report";
}) {
  const role = roleIn(useQuery(sessionQuery).data, ticket.project);
  const action = useTicketAction(ticket.id);
  const [reporting, setReporting] = useState(false);
  const [reason, setReason] = useState("");
  const id = useId();
  const failure = ticket.failure ?? null;
  const active = failure !== null && failure.dismissed === null;
  // A merged change: done, with a change request. The server checks it again.
  const merged = ticket.status === "done" && ticket.change !== null;
  const reviews = role === "reviewer" || role === "admin";
  if (part === "notice" && failure === null) return null;
  if (part === "report" && !(merged && reviews && !active)) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.mutate(
      { type: "failure", reason: reason.trim() },
      { onSuccess: () => setReporting(false) },
    );
  };
  const error = action.isError && (
    <p role="alert" className="text-destructive text-sm">
      {action.error.message}
    </p>
  );

  return (
    <div className={part === "notice" ? "mt-4 max-w-4xl space-y-2" : "space-y-2"}>
      {part === "notice" && failure && (
        <Card
          className={
            active ? "border-destructive/50 p-3 text-sm" : "p-3 text-muted-foreground text-sm"
          }
        >
          <p className="font-medium">
            {active ? "This change failed after it was merged" : "Not counted as a failure"}
          </p>
          <p className="mt-1 whitespace-pre-wrap break-words">{failure.reason}</p>
          <p className="mt-1 text-muted-foreground text-xs">
            {failure.source === "revert"
              ? `Found by nightmill${failure.repository ? ` in ${failure.repository}` : ""}`
              : `Reported by ${failure.reportedBy}`}
            , {formatDateTime(failure.at)}
            {failure.dismissed &&
              ` · dismissed by ${failure.dismissed.by ?? "a former account"}, ${formatDateTime(failure.dismissed.at)}`}
          </p>
          {active && role === "admin" && (
            <Button
              variant="outline"
              className="mt-2"
              disabled={action.isPending}
              onClick={() => action.mutate({ type: "dismiss-failure" })}
            >
              Not a failure
            </Button>
          )}
        </Card>
      )}
      {part === "report" && !reporting && (
        <p>
          <button
            type="button"
            onClick={() => setReporting(true)}
            className="cursor-pointer text-primary underline underline-offset-4"
          >
            Report a failure after the merge…
          </button>
          <span className="block text-muted-foreground text-xs">
            If the merged change caused an incident, a rollback or a quick fix: it counts in
            Delivery, and nightmill gives the project less autonomy when that happens often.
          </span>
        </p>
      )}
      {part === "report" && reporting && (
        <form onSubmit={submit} className="space-y-2 rounded-md border p-3 text-sm">
          <label htmlFor={id} className="font-medium">
            What went wrong after the merge?
          </label>
          <p className="text-muted-foreground text-xs">
            An incident, a rollback, or a fix that had to follow. It counts as a change failure in
            Delivery, and in the project's autonomy.
          </p>
          <Textarea
            id={id}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={2000}
            required
          />
          <div className="flex gap-2">
            <Button type="submit" disabled={action.isPending || reason.trim() === ""}>
              Report the failure
            </Button>
            <Button type="button" variant="ghost" onClick={() => setReporting(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {error}
    </div>
  );
}
