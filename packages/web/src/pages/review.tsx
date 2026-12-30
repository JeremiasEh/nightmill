import type { Changes, TicketDetailView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useState } from "react";
import { Architecture } from "../components/architecture.js";
import { Brief } from "../components/brief.js";
import { ExternalLink } from "../components/external-link.js";
import { FileDiff, fileAnchor } from "../components/file-diff.js";
import { Message } from "../components/message.js";
import { RiskBadge, RiskReasons } from "../components/risk.js";
import { TicketStatus } from "../components/status.js";
import { TicketActions } from "../components/ticket-actions.js";
import { Badge, type Tone } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { ApiError, changesQuery, ticketQuery } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useDrafts } from "../lib/use-drafts.js";

const route = getRouteApi("/tickets/$id/review");

export function ReviewPage() {
  const { id } = route.useParams();
  const { data: ticket, error } = useQuery(ticketQuery(id));
  if (ticket === undefined) {
    if (error === null) return <Message>Loading…</Message>;
    const missing = error instanceof ApiError && (error.status === 404 || error.status === 400);
    return <Message error>{missing ? "There is no such ticket." : error.message}</Message>;
  }
  return <Review key={id} ticket={ticket} error={error} />;
}

function Review({ ticket, error }: { ticket: TicketDetailView; error: Error | null }) {
  const { since } = route.useSearch();
  const latest = ticket.change?.sha ?? null;
  // Not simply the latest: nobody should decide on work that came in while they were reading.
  const [sha, setSha] = useState(latest);
  const changes = useQuery(changesQuery(ticket.id, sha, since));
  return (
    <>
      <title>{`Review: ${ticket.title} · nightmill`}</title>
      <nav className="mb-3 text-sm">
        <Link
          to="/tickets/$id"
          params={{ id: ticket.id }}
          className="text-muted-foreground hover:underline"
        >
          ← Back to the ticket
        </Link>
      </nav>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 break-words font-semibold text-2xl tracking-tight">
          {ticket.title}
        </h1>
        <TicketStatus ticket={ticket} />
        {ticket.risk && <RiskBadge risk={ticket.risk} />}
      </div>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {changes.error && <Message error>Cannot show the changes: {changes.error.message}</Message>}
      {changes.isPending && <Message>Loading…</Message>}
      {changes.data && (
        <Work
          // Comments belong to one state of the work.
          key={changes.data.sha}
          ticket={ticket}
          changes={changes.data}
          onLatest={() => setSha(latest)}
        />
      )}
    </>
  );
}

/** The ticket's pull requests in the project's other repositories, with their files. */
function Together({
  related,
  remarks,
  onlyNew,
}: {
  related: Changes["related"];
  remarks: AgentReviewData["feedback"];
  /** Whether only what is new since an earlier run is shown. */
  onlyNew: boolean;
}) {
  return (
    <section aria-labelledby="together" className="space-y-3">
      <h2 id="together" className="font-medium">
        Goes together with
      </h2>
      <p className="text-muted-foreground text-sm">
        The ticket's work in the project's other repositories, each a pull request of its own.
        nightmill merges them together with this one, the others first. Comment on them there.
      </p>
      {related.map(({ name, url, files, since }) => {
        const sum = (of: "added" | "deleted") => files.reduce((all, file) => all + file[of], 0);
        const what = !onlyNew
          ? ""
          : since === null
            ? "all of it, as it was not there then: "
            : files.length === 0
              ? "nothing new since then"
              : "new since then: ";
        return (
          <section key={name} aria-label={name} className="space-y-3">
            <p className="text-sm">
              <span className="font-medium">{name}</span>:{" "}
              <ExternalLink href={url}>{url}</ExternalLink>{" "}
              <span className="text-muted-foreground">
                {what}
                {(!onlyNew || since === null || files.length > 0) &&
                  `${files.length} ${files.length === 1 ? "file" : "files"}, +${sum("added")} −${sum("deleted")}`}
              </span>
            </p>
            {files.map((file) => {
              const named = { ...file, path: relatedPath(name, file.path) };
              return (
                <FileDiff
                  key={named.path}
                  file={named}
                  remarks={remarks.filter(({ path }) => path === named.path)}
                  // Comments on them go to their own pull request.
                  drafts={undefined}
                />
              );
            })}
          </section>
        );
      })}
    </section>
  );
}

/**
 * What test runs recorded, such as Playwright's videos of the ticket's
 * screens: the latest of each stage that records, also of one that failed.
 */
function Recordings({ ticket, recordings }: { ticket: string; recordings: Changes["recordings"] }) {
  const address = (run: string, path: string) =>
    `/api/v1/tickets/${ticket}/recordings/${run}/${path.split("/").map(encodeURIComponent).join("/")}`;
  return (
    <section aria-labelledby="recordings" className="space-y-3">
      <h2 id="recordings" className="font-medium">
        Recordings
      </h2>
      <p className="text-muted-foreground text-sm">
        Videos and pictures the tests took of the ticket's work: a look at it without starting it.
      </p>
      {recordings.map(({ run, stage, attempt, failed, at, files }) => (
        <section key={run} aria-label={`${stage} #${attempt}`} className="space-y-2">
          <p className="text-sm">
            <span className="font-medium">
              {stage} #{attempt}
            </span>
            , {formatDateTime(at)}
            {failed && <span className="text-destructive">: failed, these show how</span>}
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            {files.map(({ path, bytes, type }) => (
              <figure key={path} className="min-w-0 space-y-1">
                {type.startsWith("video/") ? (
                  // biome-ignore lint/a11y/useMediaCaption: test recordings have no speech to caption
                  <video
                    controls
                    preload="metadata"
                    src={address(run, path)}
                    className="max-h-96 w-full rounded-md border bg-black"
                  />
                ) : (
                  <img
                    src={address(run, path)}
                    alt={`What ${stage} recorded: ${path}`}
                    loading="lazy"
                    className="max-h-96 rounded-md border"
                  />
                )}
                <figcaption className="truncate text-muted-foreground text-xs" title={path}>
                  {path} · {Math.max(1, Math.round(bytes / 1024))} KB
                </figcaption>
              </figure>
            ))}
          </div>
        </section>
      ))}
    </section>
  );
}

/** How a file in the project's other repository `name` is named, as nightmill does. */
function relatedPath(name: string, path: string): string {
  return `${name}:${path}`;
}

function Work({
  ticket,
  changes,
  onLatest,
}: {
  ticket: TicketDetailView;
  changes: Changes;
  onLatest: () => void;
}) {
  const { sha, url, files, review, since, architecture } = changes;
  const drafts = useDrafts(ticket.id, sha);
  const [deciding, setDeciding] = useState(false);
  const outdated = ticket.change !== null && ticket.change.sha !== sha;
  const decides = (ticket.may?.decide ?? false) && ticket.phase === "gate";
  const seen = files.filter(({ quiet }) => quiet === null);
  const quiet = files.filter((file) => file.quiet !== null);
  const paths = new Set([
    ...files.map(({ path }) => path),
    ...changes.related.flatMap(({ name, files: theirs }) =>
      theirs.map(({ path }) => relatedPath(name, path)),
    ),
  ]);
  const list = (some: Changes["files"]) =>
    some.map((file) => (
      <FileDiff
        // What is new since a run starts out open or closed on its own.
        key={`${since} ${file.path}`}
        file={file}
        remarks={review?.feedback.filter(({ path }) => path === file.path) ?? []}
        drafts={decides && !outdated ? drafts : undefined}
      />
    ));
  const sum = (of: "added" | "deleted") => files.reduce((all, file) => all + file[of], 0);
  return (
    <div className="mt-4 max-w-6xl space-y-6">
      <Brief ticket={ticket} changes={changes} />
      {ticket.reason && (
        <Card className="whitespace-pre-wrap break-words p-3 text-sm">{ticket.reason}</Card>
      )}
      {ticket.risk && <RiskReasons risk={ticket.risk} />}
      {ticket.summary && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">What the agent did</summary>
          <p className="mt-2 whitespace-pre-wrap break-words">{ticket.summary}</p>
        </details>
      )}
      {review && (
        <AgentReview
          review={review}
          elsewhere={review.feedback.filter(({ path }) => path === undefined || !paths.has(path))}
        />
      )}
      {architecture && <Architecture delta={architecture} />}
      <section aria-labelledby="changes" className="space-y-3">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 id="changes" className="font-medium">
            Changes
          </h2>
          <span className="text-muted-foreground text-sm">
            {files.length} {files.length === 1 ? "file" : "files"}, +{sum("added")} −
            {sum("deleted")}
          </span>
          {url && (
            <span className="text-sm">
              <ExternalLink href={url}>Pull request</ExternalLink>
            </span>
          )}
        </div>
        <Rounds changes={changes} ticketId={ticket.id} />
        {files.length > 1 && <FileList files={[...seen, ...quiet]} />}
        {files.length === 0 && <Message>Nothing has changed.</Message>}
        {list(seen)}
        {quiet.length > 0 && (
          <div className="space-y-3 pt-3">
            <h2 className="font-medium">Most likely not worth a look</h2>
            {list(quiet)}
          </div>
        )}
      </section>
      {changes.recordings.length > 0 && (
        <Recordings ticket={ticket.id} recordings={changes.recordings} />
      )}
      {changes.related.length > 0 && (
        <Together
          related={changes.related}
          remarks={review?.feedback ?? []}
          onlyNew={changes.since !== null}
        />
      )}
      {outdated && (
        <Card role="status" className="flex flex-wrap items-center gap-3 p-3 text-sm">
          There is newer work than this.
          <Button onClick={onLatest}>Show it</Button>
        </Card>
      )}
      {(!outdated || deciding) && (
        // Stays in view while one reads the changes: the decision is what the page is for.
        <section
          aria-label="Decision"
          className="sticky bottom-0 z-10 -mx-4 max-h-[60vh] overflow-y-auto border-t bg-background/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8"
        >
          {decides && drafts.drafts.length > 0 && (
            <p className="mb-2 text-muted-foreground text-sm">
              {drafts.drafts.length} {drafts.drafts.length === 1 ? "comment goes" : "comments go"}{" "}
              to the agent if you request changes.
            </p>
          )}
          <TicketActions
            ticket={ticket}
            comments={drafts.drafts}
            onDecided={drafts.clear}
            onStarted={setDeciding}
          />
        </section>
      )}
    </div>
  );
}

/** The changed files, each leading to its diff below, with how much changed. */
function FileList({ files }: { files: Changes["files"] }) {
  return (
    <details className="rounded-lg border bg-card text-sm" open={files.length <= 12}>
      <summary className="cursor-pointer px-3 py-2 text-muted-foreground hover:text-foreground">
        Files
      </summary>
      <ul className="border-t px-3 py-2">
        {files.map(({ path, added, deleted, quiet }) => (
          <li key={path} className="flex items-baseline justify-between gap-3 py-0.5">
            <a
              href={`#${fileAnchor(path)}`}
              onClick={(event) => {
                event.preventDefault();
                const target = document.getElementById(fileAnchor(path));
                target?.scrollIntoView?.({ block: "start", behavior: "smooth" });
                target?.focus({ preventScroll: true });
              }}
              className={`min-w-0 break-all font-mono text-xs hover:underline ${quiet === null ? "" : "text-muted-foreground"}`}
            >
              {path}
            </a>
            <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
              <span className="text-success">+{added}</span>{" "}
              <span className="text-destructive">−{deleted}</span>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Lets one look at only what is new since an earlier run. */
function Rounds({ changes, ticketId }: { changes: Changes; ticketId: string }) {
  const navigate = route.useNavigate();
  const earlier = changes.rounds.slice(0, -1);
  if (earlier.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label htmlFor="since">Show</label>
      <select
        id="since"
        value={changes.since ?? ""}
        onChange={({ target }) =>
          navigate({
            params: { id: ticketId },
            search: target.value === "" ? {} : { since: target.value },
            resetScroll: false,
          })
        }
        className="h-9 max-w-full rounded-md border bg-card px-2"
      >
        <option value="">all changes</option>
        {earlier.toReversed().map(({ sha, stage, attempt, at }) => (
          <option key={sha} value={sha}>
            only what is new since {stage} #{attempt}, {formatDateTime(at)}
          </option>
        ))}
      </select>
    </div>
  );
}

type AgentReviewData = NonNullable<Changes["review"]>;
const MET: Record<AgentReviewData["criteria"][number]["met"], [string, Tone]> = {
  yes: ["Done", "success"],
  no: ["Not done", "destructive"],
  unclear: ["Unclear", "warning"],
};

function AgentReview({
  review: { approved, criteria, verification },
  elsewhere,
}: {
  review: AgentReviewData;
  /** Comments that have no place in the changes below. */
  elsewhere: AgentReviewData["feedback"];
}) {
  return (
    <section aria-labelledby="agent-review">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h2 id="agent-review" className="font-medium">
          {verification ? "Verification" : "Agent review"}
        </h2>
        <Badge tone={approved ? "success" : "warning"}>
          {verification
            ? approved
              ? "Criteria met"
              : "Criteria not met"
            : approved
              ? "Approved"
              : "Changes requested"}
        </Badge>
        <span className="text-muted-foreground text-sm">
          What another agent says. It can be wrong.
        </span>
      </div>
      {(criteria.length > 0 || elsewhere.length > 0) && (
        <Card>
          <ul className="divide-y text-sm">
            {criteria.map(({ text, met, evidence, path, line, tests }) => (
              <li key={text} className="flex items-start gap-3 px-3 py-2">
                <Badge tone={MET[met][1]}>{MET[met][0]}</Badge>
                <div className="min-w-0 break-words">
                  <p>{text}</p>
                  <p className="text-muted-foreground">
                    {evidence}
                    {path && (
                      <code className="ml-1 break-all text-xs">
                        {path}
                        {line !== undefined && `:${line}`}
                      </code>
                    )}
                  </p>
                  {verification && (
                    <p className="text-muted-foreground text-xs">
                      {tests && tests.length > 0 ? (
                        <>
                          Tested by{" "}
                          {tests.map((test, index) => (
                            <span key={test}>
                              {index > 0 && ", "}
                              <code className="break-all">{test}</code>
                            </span>
                          ))}
                        </>
                      ) : (
                        "No test checks it."
                      )}
                    </p>
                  )}
                </div>
              </li>
            ))}
            {elsewhere.map(({ path, line, body }) => (
              <li key={body} className="break-words px-3 py-2">
                {path && (
                  <code className="mr-2 break-all text-xs">
                    {path}
                    {line !== undefined && `:${line}`}
                  </code>
                )}
                <span className="whitespace-pre-wrap">{body}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
