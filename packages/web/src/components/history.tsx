import type { TicketEventView } from "@nightmill/server/api";
import { formatDateTime } from "../lib/format.js";
import { ChangeLinks } from "./change-links.js";

export function History({ events }: { events: readonly TicketEventView[] }) {
  return (
    <ol className="space-y-3 text-sm">
      {events.map(({ id, at, actor, event, ignored }) => {
        const [title, detail] = describe(event);
        return (
          <li key={id} className="border-l-2 pl-3">
            <p>{title}</p>
            {event.type === "change.published" && event.change && (
              <p className="flex flex-wrap gap-x-3">
                <ChangeLinks change={event.change} />
              </p>
            )}
            {detail && (
              <p className="whitespace-pre-wrap break-words text-muted-foreground">{detail}</p>
            )}
            {ignored !== undefined && (
              <p className="text-muted-foreground">Changed nothing: {ignored}</p>
            )}
            <p className="text-muted-foreground text-xs">
              <time dateTime={at}>{formatDateTime(at)}</time>
              {actor.type === "user" && ` · ${actor.name}`}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

type Feedback = Extract<TicketEventView["event"], { type: "gate.decided" }>["feedback"];

const comments = (feedback: Feedback) =>
  feedback
    .map(({ author, body, path, line }) => {
      const place = path && ` (${path}${line === undefined ? "" : `:${line}`})`;
      return `${author}${place ?? ""}: ${body}`;
    })
    .join("\n\n");

function describe(event: TicketEventView["event"]): [title: string, detail?: string | undefined] {
  switch (event.type) {
    case "ticket.imported":
      return ["nightmill picked up the ticket"];
    case "run.succeeded":
      if (event.review) {
        return [
          `${event.stage}: ${event.review.approved ? "approved" : "changes requested"}`,
          comments(event.review.feedback),
        ];
      }
      if (event.risk) {
        return [`${event.stage}: rated as ${event.risk.level} risk`, event.risk.rated?.summary];
      }
      return event.unchanged
        ? [`${event.stage}: done, nothing to change`, event.summary]
        : [`${event.stage}: run ${event.attempt} finished`];
    case "run.failed":
      return [`${event.stage}: run ${event.attempt} failed`, event.reason];
    case "run.held":
      return [`${event.stage}: run ${event.attempt} has to wait`, event.reason];
    case "run.asked":
      return [
        `${event.stage}: the agent asks`,
        event.questions.map(({ question }) => `- ${question}`).join("\n"),
      ];
    case "questions.answered":
      return [`${event.stage}: answered`, comments(event.answers)];
    case "change.published":
      return [`${event.stage}: published`, event.risk && `Risk: ${event.risk.level}`];
    case "change.publish_failed":
      return [`${event.stage}: publishing failed`, event.reason];
    case "gate.decided":
      return event.decision === "approved"
        ? [`${event.stage}: approved`]
        : [`${event.stage}: changes requested`, comments(event.feedback)];
    case "change.merged":
      return ["The pull request was merged"];
    case "change.merge_failed":
      return event.conflict
        ? [`It conflicts with ${event.conflict.target}: the agent resolves that`, event.reason]
        : ["nightmill did not merge the pull request", event.reason];
    case "change.closed":
      return ["The pull request was closed without merging"];
    case "ticket.retried":
      return ["Tried again"];
    case "ticket.taken":
      return [`${event.by} took it over, to work on the branch by hand`];
    case "ticket.given_back":
      return ["Given back to the agent", comments(event.feedback)];
    case "ticket.cancelled":
      return ["Cancelled"];
    default:
      // A newer server may know more events than a page that has been open for long.
      return [(event as { type: string }).type];
  }
}
