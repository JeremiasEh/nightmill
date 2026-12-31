import type {
  CostView,
  SessionView,
  SharedBudgetView,
  StopView,
  TicketView,
} from "@nightmill/server/api";
import { open as chooseFolder } from "@tauri-apps/plugin-dialog";
import { RiskBadge } from "@web/components/risk.js";
import { Button } from "@web/components/ui/button.js";
import { Textarea } from "@web/components/ui/textarea.js";
import { formatAge, formatCost } from "@web/lib/format.js";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { type AppState, api, native, reason, type Update } from "./native.js";

const host = (url: string) => url.replace(/^https?:\/\//, "");

/** What the phase asks of the person, in the web interface's words, and at which stage. */
function waitsFor(ticket: TicketView): string {
  const at = ticket.stage ? ` · ${ticket.stage}` : "";
  if (ticket.phase === "gate") return `Ready for your review${at}`;
  if (ticket.phase === "question") return `The agent asks${at}`;
  if (ticket.phase === "taken") return `Taken over${at}`;
  if (ticket.phase === "merge") return "Ready to merge";
  return `${ticket.phase ?? ticket.status}${at}`;
}

/** Runs an action, and keeps what went wrong to show it. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const said = await action();
      if (typeof said === "string") setDone(said);
      return true;
    } catch (error) {
      setError(reason(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, done, run };
}

function Said({ error, done }: { error: string | null; done: string | null }) {
  if (error)
    return (
      <p role="alert" className="text-destructive text-xs">
        {error}
      </p>
    );
  if (done)
    return (
      <p role="status" className="text-success text-xs">
        {done}
      </p>
    );
  return null;
}

/** The checkout of the project: the one chosen before, or one to choose now. */
async function checkoutFor(state: AppState, project: string): Promise<boolean> {
  const key = `${state.current} ${project}`;
  if (state.settings.checkouts[key]) return true;
  await native.holdPanel(true);
  try {
    const folder = await chooseFolder({
      directory: true,
      title: `Where is ${project} checked out on this Mac?`,
    });
    if (typeof folder !== "string") return false;
    await native.setCheckout(project, folder);
    return true;
  } finally {
    await native.holdPanel(false);
  }
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <h2 className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
        {title}
        {count !== undefined && count > 0 && ` (${count})`}
      </h2>
      {children}
    </section>
  );
}

function TicketHead({ ticket, now }: { ticket: TicketView; now: number }) {
  return (
    <>
      <div className="flex items-center justify-between gap-2 text-muted-foreground text-xs">
        <span>
          {ticket.project} · {ticket.externalId}
        </span>
        {ticket.risk && <RiskBadge risk={ticket.risk} />}
      </div>
      <button
        type="button"
        className="block w-full cursor-pointer text-left font-medium text-sm hover:underline"
        onClick={() => native.openWeb(`/tickets/${ticket.id}`)}
      >
        {ticket.title}
      </button>
      <p className="text-muted-foreground text-xs">
        {waitsFor(ticket)} · {formatAge(ticket.since, now)}
      </p>
    </>
  );
}

function Waiting({ ticket, state, now }: { ticket: TicketView; state: AppState; now: number }) {
  const [open, setOpen] = useState<"approve" | "changes" | "answer" | null>(null);
  const [comment, setComment] = useState("");
  const [answers, setAnswers] = useState<string[]>(() => ticket.questions?.map(() => "") ?? []);
  const { busy, error, done, run } = useAction();
  const at = { stage: ticket.stage, attempt: ticket.attempt };
  const decide = (decision: "approved" | "rejected") =>
    run(async () => {
      await api("POST", `/tickets/${ticket.id}/decision`, {
        ...at,
        decision,
        ...(decision === "rejected" && { comment }),
      });
      setOpen(null);
      return decision === "approved" ? "Approved." : "Sent back with your comment.";
    });
  const answer = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await api("POST", `/tickets/${ticket.id}/answers`, { ...at, answers });
      setOpen(null);
      return "Answered.";
    });
  };
  const takeOver = () =>
    run(async () => {
      if (!(await checkoutFor(state, ticket.project))) return;
      const taken = await native.takeOver(ticket.id, ticket.project);
      return `Yours: ${taken.folder} is on ${taken.branch}.`;
    });

  return (
    <li className="space-y-2 rounded-md border bg-card p-3">
      <TicketHead ticket={ticket} now={now} />
      {ticket.summary && <p className="line-clamp-3 text-xs">{ticket.summary}</p>}
      {open === null && (
        <div className="flex flex-wrap gap-2">
          {ticket.phase === "gate" && ticket.may?.decide && (
            <>
              <Button onClick={() => setOpen("approve")} disabled={busy}>
                Approve
              </Button>
              <Button variant="outline" onClick={() => setOpen("changes")} disabled={busy}>
                Request changes…
              </Button>
            </>
          )}
          {ticket.phase === "question" && ticket.may?.answer && (
            <Button onClick={() => setOpen("answer")} disabled={busy}>
              Answer…
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() =>
              native.openWeb(
                ticket.phase === "gate" ? `/tickets/${ticket.id}/review` : `/tickets/${ticket.id}`,
              )
            }
          >
            {ticket.phase === "gate" ? "Review" : "Open"}
          </Button>
          <Button variant="ghost" onClick={takeOver} disabled={busy}>
            Take over
          </Button>
        </div>
      )}
      {open === "approve" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Approve {ticket.externalId}?</span>
          <Button onClick={() => decide("approved")} disabled={busy}>
            Yes, approve
          </Button>
          <Button variant="ghost" onClick={() => setOpen(null)}>
            No
          </Button>
        </div>
      )}
      {open === "changes" && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide("rejected");
          }}
        >
          <label className="block text-xs" htmlFor={`changes-${ticket.id}`}>
            What should change
          </label>
          <Textarea
            id={`changes-${ticket.id}`}
            required
            rows={3}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || comment.trim() === ""}>
              Send back
            </Button>
            <Button variant="ghost" type="button" onClick={() => setOpen(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {open === "answer" && (
        <form className="space-y-3" onSubmit={answer}>
          {(ticket.questions ?? []).map((question, index) => (
            <fieldset key={question.question} className="space-y-1">
              <legend className="text-xs">{question.question}</legend>
              <div className="flex flex-wrap gap-1">
                {question.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={answers[index] === option}
                    className="cursor-pointer rounded-full border px-2 py-0.5 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    onClick={() =>
                      setAnswers((before) => before.map((a, i) => (i === index ? option : a)))
                    }
                  >
                    {option}
                  </button>
                ))}
              </div>
              <Textarea
                aria-label={`Answer: ${question.question}`}
                rows={2}
                value={answers[index] ?? ""}
                placeholder={question.assumption ? `Otherwise: ${question.assumption}` : ""}
                onChange={(event) =>
                  setAnswers((before) =>
                    before.map((a, i) => (i === index ? event.target.value : a)),
                  )
                }
              />
            </fieldset>
          ))}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>
              Send answers
            </Button>
            <Button variant="ghost" type="button" onClick={() => setOpen(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      <Said error={error} done={done} />
    </li>
  );
}

function Taken({ ticket, state, now }: { ticket: TicketView; state: AppState; now: number }) {
  const [giving, setGiving] = useState(false);
  const [message, setMessage] = useState("");
  const { busy, error, done, run } = useAction();
  const hasCheckout = Boolean(state.settings.checkouts[`${state.current} ${ticket.project}`]);
  return (
    <li className="space-y-2 rounded-md border bg-card p-3">
      <TicketHead ticket={ticket} now={now} />
      {!giving ? (
        <div className="flex flex-wrap gap-2">
          {hasCheckout && (
            <Button
              variant="outline"
              onClick={() => run(() => native.openCheckout(ticket.project))}
              disabled={busy}
            >
              Open checkout
            </Button>
          )}
          <Button onClick={() => setGiving(true)}>Give back…</Button>
        </div>
      ) : (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await native.giveBack(ticket.id, ticket.project, message);
              setGiving(false);
              return "Given back: the agent goes on from your commits.";
            });
          }}
        >
          <label className="block text-xs" htmlFor={`back-${ticket.id}`}>
            What you did, and what is left
          </label>
          <Textarea
            id={`back-${ticket.id}`}
            required
            rows={3}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || message.trim() === ""}>
              Give back
            </Button>
            <Button variant="ghost" type="button" onClick={() => setGiving(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      <Said error={error} done={done} />
    </li>
  );
}

/** A newer app: installed by the app if it is signed for it, otherwise a link to download it. */
function UpdateNotice({ update }: { update: Update }) {
  const { busy, error, run } = useAction();
  return (
    <div className="space-y-2 rounded-md border p-2 text-xs">
      <p>
        nightmill app {update.version} is out.{" "}
        <button
          type="button"
          className="cursor-pointer underline"
          onClick={() => native.openLink(update.url)}
        >
          {update.installable ? "What is new" : "Download it"}
        </button>
      </p>
      {update.installable && (
        <Button disabled={busy} onClick={() => run(native.installUpdate)}>
          {busy ? "Installing…" : "Install and restart"}
        </Button>
      )}
      <Said error={error} done={null} />
    </div>
  );
}

function Stops({ stops, admin }: { stops: StopView[]; admin: boolean }) {
  const { busy, error, run } = useAction();
  if (stops.length === 0) return null;
  return (
    <div role="alert" className="space-y-1 rounded-md border border-destructive p-3 text-sm">
      {stops.map((stop) => (
        <div key={`${stop.scope} ${stop.name}`} className="flex items-start justify-between gap-2">
          <p>
            <strong className="text-destructive">
              {stop.scope === "instance" ? "Everything is stopped" : `${stop.name} is stopped`}
            </strong>
            : {stop.reason} <span className="text-muted-foreground text-xs">({stop.by})</span>
          </p>
          {admin && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const query = new URLSearchParams({
                    scope: stop.scope,
                    ...(stop.name && { name: stop.name }),
                  });
                  await api("DELETE", `/stops?${query}`);
                })
              }
            >
              Resume
            </Button>
          )}
        </div>
      ))}
      <Said error={error} done={null} />
    </div>
  );
}

function EmergencyStop() {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState("");
  const { busy, error, run } = useAction();
  if (!open)
    return (
      <Button variant="ghost" className="text-destructive" onClick={() => setOpen(true)}>
        Emergency stop…
      </Button>
    );
  return (
    <form
      className="w-full space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await api("PUT", "/stops", { scope: "instance", reason: why });
          setOpen(false);
        });
      }}
    >
      <label className="block text-xs" htmlFor="stop-reason">
        Stop every run of every project, now. Why?
      </label>
      <Textarea
        id="stop-reason"
        required
        rows={2}
        value={why}
        onChange={(event) => setWhy(event.target.value)}
      />
      <div className="flex gap-2">
        <Button variant="destructive" type="submit" disabled={busy || why.trim() === ""}>
          Stop everything
        </Button>
        <Button variant="ghost" type="button" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      <Said error={error} done={null} />
    </form>
  );
}

function Costs({ at }: { at: number }) {
  const [costs, setCosts] = useState<{ costs: CostView[]; budgets: SharedBudgetView[] } | null>(
    null,
  );
  // Asked again with each snapshot: costs change as runs end.
  useEffect(() => {
    if (at === 0) return;
    api<{ costs: CostView[]; budgets: SharedBudgetView[] }>("GET", "/costs?period=month")
      .then(setCosts)
      .catch(() => setCosts(null));
  }, [at]);
  if (!costs) return null;
  const spent = costs.costs.reduce((sum, row) => sum + row.costMicroUsd, 0);
  const budget = costs.budgets
    .find(({ scope }) => scope === "all projects")
    ?.budgets.find(({ period }) => period === "month");
  return (
    <p className="text-muted-foreground text-xs">
      This month: {formatCost(spent)}
      {budget && ` of ${formatCost(budget.limitMicroUsd)}`}
    </p>
  );
}

export function Panel({
  state,
  update,
  onSettings,
  onChanged,
}: {
  state: AppState;
  update: Update | null;
  onSettings: () => void;
  onChanged: () => void;
}) {
  const { snapshot } = state;
  const [now, setNow] = useState(() => Date.now());
  const [session, setSession] = useState<SessionView | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!state.current) return;
    setSession(null);
    api<SessionView>("GET", "/session")
      .then(setSession)
      .catch(() => setSession(null));
  }, [state.current]);
  const admin = session?.role === "admin";
  const running = snapshot.running;

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        {state.instances.length > 1 ? (
          <select
            aria-label="nightmill"
            className="min-w-0 flex-1 truncate rounded-md border bg-card px-2 py-1 text-sm"
            value={state.current ?? ""}
            onChange={async (event) => {
              await native.switchTo(event.target.value);
              onChanged();
            }}
          >
            {state.instances.map((instance) => (
              <option key={instance.url} value={instance.url}>
                {host(instance.url)}
              </option>
            ))}
          </select>
        ) : (
          <span className="min-w-0 flex-1 truncate font-medium text-sm">
            {state.current && host(state.current)}
          </span>
        )}
        <Button variant="ghost" aria-label="Refresh" title="Refresh" onClick={native.refresh}>
          ↻
        </Button>
        <Button variant="ghost" aria-label="Settings" title="Settings" onClick={onSettings}>
          ⚙
        </Button>
      </header>
      <main className="flex-1 space-y-4 overflow-y-auto p-3">
        {update && <UpdateNotice update={update} />}
        <Stops stops={snapshot.stops} admin={admin} />
        {snapshot.error && (
          <p role="alert" className="text-destructive text-sm">
            {snapshot.error}
          </p>
        )}
        <Section title="Waiting for you" count={snapshot.waiting.length}>
          {snapshot.at === 0 && !snapshot.error ? (
            <p className="text-muted-foreground text-sm">Asking nightmill…</p>
          ) : snapshot.waiting.length === 0 ? (
            <p className="text-muted-foreground text-sm">Nothing waits for you.</p>
          ) : (
            <ul className="space-y-2">
              {snapshot.waiting.map((ticket) => (
                <Waiting
                  key={`${ticket.id} ${ticket.stage} ${ticket.attempt}`}
                  ticket={ticket}
                  state={state}
                  now={now}
                />
              ))}
            </ul>
          )}
        </Section>
        {snapshot.taken.length > 0 && (
          <Section title="Taken over" count={snapshot.taken.length}>
            <ul className="space-y-2">
              {snapshot.taken.map((ticket) => (
                <Taken key={ticket.id} ticket={ticket} state={state} now={now} />
              ))}
            </ul>
          </Section>
        )}
        {running.length > 0 && (
          <Section title="Running" count={running.length}>
            <ul className="space-y-1 text-sm">
              {running.slice(0, 8).map((ticket) => (
                <li key={ticket.id}>
                  <button
                    type="button"
                    className="block w-full cursor-pointer truncate text-left hover:underline"
                    onClick={() => native.openWeb(`/tickets/${ticket.id}`)}
                  >
                    <span className="text-muted-foreground">{ticket.externalId}</span>{" "}
                    {ticket.title}
                  </button>
                  <span className="text-muted-foreground text-xs">
                    {ticket.stage} · {formatAge(ticket.since, now)}
                  </span>
                </li>
              ))}
              {running.length > 8 && (
                <li className="text-muted-foreground text-xs">and {running.length - 8} more</li>
              )}
            </ul>
          </Section>
        )}
      </main>
      <footer className="space-y-2 border-t px-3 py-2">
        <Costs at={snapshot.at} />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => native.openWeb("/")}>
            Open nightmill
          </Button>
          {admin && <EmergencyStop />}
        </div>
      </footer>
    </div>
  );
}
