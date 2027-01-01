import type { RunView, TicketDetailView } from "@nightmill/server/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback } from "react";
import { ChangeFailure } from "../components/change-failure.js";
import { ChangeLinks } from "../components/change-links.js";
import { ExternalLink } from "../components/external-link.js";
import { TicketFollowUps } from "../components/follow-ups.js";
import { History } from "../components/history.js";
import { Message } from "../components/message.js";
import { Pipeline } from "../components/pipeline.js";
import { RiskBadge, RiskReasons } from "../components/risk.js";
import { RunLog } from "../components/run-log.js";
import { RunStatus, TicketStatus } from "../components/status.js";
import { TicketActions } from "../components/ticket-actions.js";
import { buttonClass } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { ApiError, sessionQuery, ticketQuery } from "../lib/api.js";
import { formatCost, formatCount, formatDateTime, formatDuration } from "../lib/format.js";
import { stepsOf } from "../lib/steps.js";
import { useNow } from "../lib/use-now.js";
import { cn } from "../lib/utils.js";

const route = getRouteApi("/tickets/$id");

/** What the person is asked for, by what the ticket waits at. */
const WAITING: Record<string, string> = {
  gate: "Ready for your review",
  merge: "Ready to merge",
  question: "The agent asks before it works",
  manual: "A step for a person",
  blocked: "Stuck: it needs a person",
};

export function TicketPage() {
  const { id } = route.useParams();
  const { data: ticket, error } = useQuery(ticketQuery(id));
  if (ticket === undefined) {
    if (error === null) return <Message>Loading…</Message>;
    const missing = error instanceof ApiError && (error.status === 404 || error.status === 400);
    return <Message error>{missing ? "There is no such ticket." : error.message}</Message>;
  }
  return <Ticket ticket={ticket} error={error} />;
}

function Ticket({ ticket, error }: { ticket: TicketDetailView; error: Error | null }) {
  const { run: wanted } = route.useSearch();
  const client = useQueryClient();
  const onUnauthorized = useCallback(
    () => client.setQueryData(sessionQuery.queryKey, null),
    [client],
  );
  // Without a choice the latest run, so that the page moves on with the ticket.
  const run = ticket.runs.find(({ id }) => id === wanted) ?? ticket.runs.at(-1);
  const { change } = ticket;
  return (
    <>
      <title>{`${ticket.title} · nightmill`}</title>
      <nav className="mb-3 text-sm">
        <Link
          to="/board"
          search={{ project: ticket.project }}
          className="text-muted-foreground hover:underline"
        >
          ← Tickets of {ticket.project}
        </Link>
      </nav>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 break-words font-semibold text-2xl tracking-tight">
          {ticket.title}
        </h1>
        <TicketStatus ticket={ticket} />
      </div>
      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-sm">
        {ticket.url ? (
          <ExternalLink href={ticket.url}>{ticket.externalId}</ExternalLink>
        ) : (
          <span>{ticket.externalId}</span>
        )}
        <span>{ticket.project}</span>
        {/* Without steps to show, the pull request is named here, else in its own step. */}
        {change && !stepsOf(ticket).some(({ kind }) => kind === "merge") && (
          <ChangeLinks change={change} />
        )}
        <span>{formatCost(ticket.costMicroUsd)} spent</span>
        {ticket.replay && (
          <Link
            to="/tickets/$id"
            params={{ id: ticket.replay.ticket }}
            search={{ run: ticket.replay.run }}
            className="text-primary underline underline-offset-4"
          >
            Repeats a run of another ticket
          </Link>
        )}
      </p>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {ticket.status === "waiting" ? (
        // What a person has to do, in one place: why it waits, how risky it is, and the buttons.
        <section
          aria-labelledby="waiting-title"
          className="mt-5 max-w-4xl rounded-lg border border-primary/60 bg-card p-4"
        >
          <h2
            id="waiting-title"
            className="font-mono text-primary text-xs uppercase tracking-[0.08em]"
          >
            {WAITING[ticket.phase ?? ""] ?? "Waiting for a person"}
          </h2>
          {ticket.phase === "merge" ? (
            <p className="mt-2 text-sm">
              Every stage passed. Merge the pull request
              {change ? (
                <>
                  {" "}
                  <ExternalLink href={change.url}>#{change.id}</ExternalLink>
                </>
              ) : null}{" "}
              in the repository: the ticket is done once it is merged. nightmill does not merge what
              people approved.
            </p>
          ) : (
            ticket.reason && (
              <p className="mt-2 whitespace-pre-wrap break-words text-sm">{ticket.reason}</p>
            )
          )}
          {ticket.risk && ticket.risk.reasons.length > 0 && (
            <div className="mt-3">
              <RiskReasons risk={ticket.risk} />
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-start gap-2">
            {ticket.phase === "gate" && change && (
              <Link
                to="/tickets/$id/review"
                params={{ id: ticket.id }}
                className={buttonClass("outline")}
              >
                Review the changes
              </Link>
            )}
            <TicketActions key={ticket.id} ticket={ticket} />
          </div>
        </section>
      ) : (
        <>
          {ticket.reason && (
            <Card className="mt-4 max-w-4xl whitespace-pre-wrap break-words p-3 text-sm">
              {ticket.reason}
            </Card>
          )}
          <div className="mt-4 max-w-4xl empty:hidden">
            <TicketActions key={ticket.id} ticket={ticket} />
          </div>
        </>
      )}
      <section aria-labelledby="steps-title" className="mt-6">
        <div className="mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 id="steps-title" className="font-medium">
            Steps
          </h2>
          {ticket.risk && <RiskBadge risk={ticket.risk} />}
          {(change || (ticket.replay && ticket.status === "done")) && (
            <Link
              to="/tickets/$id/review"
              params={{ id: ticket.id }}
              className="text-primary text-sm underline underline-offset-4"
            >
              See what changed
            </Link>
          )}
          {(ticket.previews ?? []).map(({ environment, url }) => (
            <span key={environment} className="text-sm">
              <ExternalLink href={url}>Preview on {environment}</ExternalLink>
            </span>
          ))}
        </div>
        <Pipeline ticket={ticket} />
        {ticket.status !== "waiting" && ticket.risk && ticket.risk.reasons.length > 0 && (
          <div className="mt-3 max-w-4xl">
            <RiskReasons risk={ticket.risk} />
          </div>
        )}
      </section>
      <ChangeFailure key={`failure-${ticket.id}`} ticket={ticket} part="notice" />
      <div className="mt-6 grid gap-6 2xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-6">
          <section>
            <h2 className="mb-2 font-medium">Runs</h2>
            {run === undefined ? (
              <Message>No run has started yet.</Message>
            ) : (
              <RunTable runs={ticket.runs} selected={run.id} ticketId={ticket.id} />
            )}
          </section>
          {run && (
            <section>
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-medium">
                  Log of {run.stage}, run {run.attempt}
                </h2>
                {run.repeatable && ticket.replay === null && (
                  <Link
                    to="/quality"
                    search={{ run: run.id, project: ticket.project, stage: run.stage }}
                    className="text-primary text-sm underline underline-offset-4"
                  >
                    Try with another model or prompt
                  </Link>
                )}
              </div>
              {run.error && (
                <p className="mb-2 whitespace-pre-wrap break-words text-destructive text-sm">
                  {run.error}
                </p>
              )}
              <RunLog key={run.id} runId={run.id} onUnauthorized={onUnauthorized} />
            </section>
          )}
        </div>
        <div className="space-y-6">
          <TicketFollowUps ticketId={ticket.id} />
          <section>
            <h2 className="mb-2 font-medium">History</h2>
            <History events={ticket.history} />
          </section>
          <Records ticket={ticket} />
        </div>
      </div>
    </>
  );
}

function RunTable({
  runs,
  selected,
  ticketId,
}: {
  runs: readonly RunView[];
  selected: string;
  ticketId: string;
}) {
  const cell = "px-3 py-2 text-left whitespace-nowrap";
  return (
    <Card className="relative overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            {["Run", "Status", "Started", "Time", "Model", "Tokens in / out", "Cost"].map(
              (title) => (
                <th key={title} scope="col" className={cn(cell, "font-medium")}>
                  {title}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr
              key={run.id}
              className={cn("border-b last:border-0", run.id === selected && "bg-muted")}
            >
              <td className={cell}>
                <Link
                  to="/tickets/$id"
                  params={{ id: ticketId }}
                  search={{ run: run.id }}
                  resetScroll={false}
                  aria-current={run.id === selected ? "true" : undefined}
                  className="text-primary underline underline-offset-4"
                >
                  {run.stage} #{run.attempt}
                </Link>
              </td>
              <td className={cell}>
                <RunStatus status={run.status} />
              </td>
              <td className={cell}>{run.startedAt ? formatDateTime(run.startedAt) : "–"}</td>
              <td className={cn(cell, "tabular-nums")}>
                <RunTime run={run} />
              </td>
              <td className={cell}>
                {run.pipelineUrl && /^https?:\/\//.test(run.pipelineUrl) ? (
                  <a
                    href={run.pipelineUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-4"
                    title="The repository's CI/CD deploys; nightmill started this pipeline and follows it"
                  >
                    CI pipeline
                  </a>
                ) : (
                  (run.model ?? "–")
                )}
                {run.failoverFrom && (
                  <div
                    className="text-muted-foreground text-xs"
                    title="The provider of that model failed the try before"
                  >
                    instead of {run.failoverFrom}
                  </div>
                )}
              </td>
              <td className={cn(cell, "tabular-nums")}>
                {formatCount(run.inputTokens)} / {formatCount(run.outputTokens)}
              </td>
              <td className={cn(cell, "tabular-nums")}>{formatCost(run.costMicroUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function RunTime({ run: { startedAt, finishedAt } }: { run: RunView }) {
  const now = useNow(1000);
  if (startedAt === null) return "–";
  const end = finishedAt === null ? now : Date.parse(finishedAt);
  return formatDuration(end - Date.parse(startedAt));
}

/** For later: the signed record for audits, and a failure of the change after its merge. */
function Records({ ticket }: { ticket: TicketDetailView }) {
  if (ticket.replay) return null;
  return (
    <section aria-labelledby="records-title" className="space-y-2 border-t pt-4 text-sm">
      <h2 id="records-title" className="font-medium text-muted-foreground text-xs">
        Records
      </h2>
      <p>
        <a
          href={`/api/v1/tickets/${encodeURIComponent(ticket.id)}/evidence`}
          download
          className="text-primary underline underline-offset-4"
        >
          Download the evidence
        </a>
        <span className="block text-muted-foreground text-xs">
          A signed file for audits: how the change came to be and who let it through.
        </span>
      </p>
      <ChangeFailure key={`report-${ticket.id}`} ticket={ticket} part="report" />
    </section>
  );
}
