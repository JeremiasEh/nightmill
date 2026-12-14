import type { TicketView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { type LineComment, sessionQuery, type TicketAction } from "../lib/api.js";
import { useTicketAction } from "../lib/use-ticket-action.js";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";

type Kind = "approve" | "reject" | "cancel";
/** What was on the screen when someone started to decide. Only that is decided. */
interface Started {
  kind: Kind;
  stage: string;
  attempt: number;
}

const TEXTS: Record<Kind, { title: string; confirm: string }> = {
  approve: { title: "Approve this stage?", confirm: "Approve" },
  reject: { title: "What should change?", confirm: "Request changes" },
  cancel: { title: "Stop working on this ticket?", confirm: "Cancel ticket" },
};

/** What a human can do to a ticket in its current state. */
export function TicketActions({
  ticket,
  comments = [],
  onDecided,
  onStarted,
}: {
  ticket: TicketView;
  /** On files and lines. They go to the agent if changes are requested. */
  comments?: readonly LineComment[];
  /** Changes were requested, with the comments. */
  onDecided?: () => void;
  /** Whether someone is in the middle of a decision. */
  onStarted?: (started: boolean) => void;
}) {
  const [started, setStarted] = useState<Started | null>(null);
  const action = useTicketAction(ticket.id);
  const role = useQuery(sessionQuery).data?.role;
  const { phase, stage, attempt, status } = ticket;

  const start = (kind: Kind) => {
    action.reset();
    setStarted({ kind, stage: stage ?? "", attempt });
    onStarted?.(true);
  };
  const stop = () => {
    setStarted(null);
    onStarted?.(false);
  };
  const submit = (body: TicketAction) =>
    action.mutate(body, {
      onSuccess: () => {
        stop();
        if (body.type === "decision") onDecided?.();
      },
    });

  const error = action.isError && (
    <p role="alert" className="text-destructive text-sm">
      {action.error.message}
    </p>
  );
  if (started !== null) {
    return (
      <div className="space-y-2">
        <Confirmation
          ticket={ticket}
          started={started}
          comments={comments}
          pending={action.isPending}
          onSubmit={submit}
          onClose={() => {
            action.reset();
            stop();
          }}
        />
        {error}
      </div>
    );
  }
  // The server checks this again.
  const admin = role === "admin";
  const decides = (admin || role === "reviewer") && (phase === "gate" || phase === "manual");
  if (status === "done" || status === "cancelled" || (!admin && !decides)) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {decides && phase === "gate" && (
          <>
            <Button onClick={() => start("approve")}>Approve…</Button>
            <Button variant="outline" onClick={() => start("reject")}>
              Request changes…
            </Button>
          </>
        )}
        {decides && phase === "manual" && (
          <Button onClick={() => start("approve")}>Approve…</Button>
        )}
        {admin && phase === "blocked" && (
          <Button onClick={() => submit({ type: "retry" })} disabled={action.isPending}>
            Try again
          </Button>
        )}
        {admin && (
          <Button variant="ghost" onClick={() => start("cancel")}>
            Cancel ticket…
          </Button>
        )}
      </div>
      {error}
    </div>
  );
}

function Confirmation({
  ticket,
  started,
  comments,
  pending,
  onSubmit,
  onClose,
}: {
  ticket: TicketView;
  started: Started;
  comments: readonly LineComment[];
  pending: boolean;
  onSubmit: (action: TicketAction) => void;
  onClose: () => void;
}) {
  const { kind, stage, attempt } = started;
  const [comment, setComment] = useState("");
  const id = useId();
  const count = `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`;
  const open = ticket.status !== "done" && ticket.status !== "cancelled";
  const same = ticket.stage === stage && ticket.attempt === attempt;
  const decidable = ticket.phase === "gate" || ticket.phase === "manual";
  const valid = open && (kind === "cancel" || (same && decidable));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (kind === "cancel") return onSubmit({ type: "cancel" });
    const decision = kind === "approve" ? "approved" : "rejected";
    onSubmit({
      type: "decision",
      stage,
      attempt,
      decision,
      comment: comment.trim(),
      ...(kind === "reject" && comments.length > 0 && { comments: [...comments] }),
    });
  };
  return (
    <form onSubmit={submit} className="space-y-3 rounded-md border p-3 text-sm">
      {kind === "reject" ? (
        <div className="space-y-2">
          <label htmlFor={id} className="block font-medium">
            {TEXTS.reject.title}
          </label>
          <Textarea
            id={id}
            value={comment}
            onChange={({ target }) => setComment(target.value)}
            maxLength={20_000}
            autoFocus
            required={comments.length === 0}
          />
          {comments.length > 0 && (
            <p>
              {count} on the changes {comments.length === 1 ? "goes" : "go"} with it.
            </p>
          )}
          <p className="text-muted-foreground">
            The agent gets this comment and works on the same pull request again.
          </p>
        </div>
      ) : (
        <div>
          <p className="font-medium">{TEXTS[kind].title}</p>
          <p className="text-muted-foreground">
            {kind === "approve"
              ? "The ticket goes on to the next stage, or is done after the last one. This does not merge the pull request."
              : "This cannot be undone. A run that is going on is stopped; a pull request stays open."}
          </p>
          {comments.length > 0 && (
            <p className="text-warning">
              Nobody will get your {count}. Request changes to send{" "}
              {comments.length === 1 ? "it" : "them"}.
            </p>
          )}
        </div>
      )}
      {!valid && (
        <p role="alert" className="text-warning">
          The ticket has moved on in the meantime. Look at it again before you decide.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant={kind === "cancel" ? "destructive" : "default"}
          disabled={
            pending ||
            !valid ||
            (kind === "reject" && comment.trim() === "" && comments.length === 0)
          }
        >
          {TEXTS[kind].confirm}
        </Button>
        <Button variant="outline" onClick={onClose} disabled={pending}>
          Back
        </Button>
      </div>
    </form>
  );
}
