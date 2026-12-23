import type { Eval, EvalItem, Quality } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { FormEvent, ReactNode } from "react";
import { Message } from "../components/message.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { qualityQuery, sessionQuery, startEval } from "../lib/api.js";
import { formatCost, formatDateTime, formatDuration } from "../lib/format.js";
import { cn } from "../lib/utils.js";

const route = getRouteApi("/quality");
const cell = "px-3 py-2 text-left whitespace-nowrap";
const figure = cn(cell, "text-right tabular-nums");
const percent = (part: number, all: number) =>
  all === 0 ? "–" : `${Math.round((part / all) * 100)}%`;
const duration = (seconds: number | null) =>
  seconds === null ? "–" : formatDuration(seconds * 1000);

export function QualityPage() {
  const { data, error } = useQuery(qualityQuery);
  const admin = useQuery(sessionQuery).data?.role === "admin";
  return (
    <>
      <title>Quality · nightmill</title>
      <h1 className="font-semibold text-xl">Quality</h1>
      <p className="mt-1 mb-4 max-w-4xl text-muted-foreground text-sm">
        How the work of each stage was received, by model and version of its instructions. Tickets
        finished in the last 90 days.
      </p>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {!data && !error && <Message>Loading…</Message>}
      {data && (
        <div className="max-w-5xl space-y-8">
          {data.quality.length === 0 ? (
            <Message>No ticket has finished yet.</Message>
          ) : (
            <QualityTable rows={data.quality} />
          )}
          {admin && <Compare quality={data.quality} />}
          {data.evals.length > 0 && (
            <section>
              <h2 className="mb-2 font-medium">Comparisons</h2>
              <div className="space-y-4">
                {data.evals.map((result) => (
                  <Comparison key={result.id} result={result} />
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </>
  );
}

function Table({ head, children }: { head: [string, string][]; children: ReactNode }) {
  return (
    <Card className="relative overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            {head.map(([title, className]) => (
              <th key={title} scope="col" className={cn(className, "font-medium")}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </Card>
  );
}

function QualityTable({ rows }: { rows: readonly Quality[] }) {
  return (
    <Table
      head={[
        ["Stage", cell],
        ["Model", cell],
        ["Instructions", cell],
        ["Tickets", figure],
        ["Accepted at once", figure],
        ["Cancelled", figure],
        ["Results per ticket", figure],
        ["Cost per ticket", figure],
        ["Time per ticket", figure],
      ]}
    >
      {rows.map((row) => (
        <tr
          key={`${row.project} ${row.stage} ${row.model} ${row.instructions}`}
          className="border-b last:border-0"
        >
          <td className={cell}>
            {row.project}/{row.stage}
          </td>
          <td className={cell}>{row.model}</td>
          <td className={cell}>{row.instructions ? <code>{row.instructions}</code> : "–"}</td>
          <td className={figure}>{row.tickets}</td>
          <td className={figure}>{percent(row.accepted, row.tickets)}</td>
          <td className={figure}>{row.cancelled}</td>
          <td className={figure}>{row.rounds.toFixed(1)}</td>
          <td className={figure}>{formatCost(row.costMicroUsd)}</td>
          <td className={figure}>{duration(row.seconds)}</td>
        </tr>
      ))}
    </Table>
  );
}

function Compare({ quality }: { quality: readonly Quality[] }) {
  const { run, project, stage } = route.useSearch();
  const navigate = route.useNavigate();
  const client = useQueryClient();
  const start = useMutation({
    mutationFn: startEval,
    onSuccess: () => {
      void client.invalidateQueries(qualityQuery);
      void navigate({ search: {} });
    },
  });
  const one = run !== undefined && project !== undefined && stage !== undefined;
  const stages = [...new Set(quality.map((row) => `${row.project}/${row.stage}`))];
  if (!one && stages.length === 0) return null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || undefined;
    const [slug = "", ...name] = (text("stage") ?? "").split("/");
    start.mutate({
      project: one ? project : slug,
      stage: one ? stage : name.join("/"),
      model: text("model"),
      promptRef: text("promptRef"),
      runs: one ? { id: run } : { last: Number(text("last")) },
      judge: form.get("judge") !== null,
    });
  };
  return (
    <section>
      <h2 className="mb-2 font-medium">Try something else</h2>
      <Card className="p-4">
        <form onSubmit={submit} className="space-y-4">
          <p className="text-muted-foreground text-sm">
            Repeats earlier runs from the same commit and with the same ticket text. Nothing is
            published. Each one costs about as much as it did the first time, and counts towards the
            project's budget.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            {one ? (
              <p className="text-sm">
                One run of {project}/{stage}.{" "}
                <Link to="/quality" className="text-primary underline underline-offset-4">
                  Repeat several instead
                </Link>
              </p>
            ) : (
              <>
                <Field id="stage" label="Stage">
                  <select
                    id="stage"
                    name="stage"
                    className="h-9 w-full rounded-md border bg-card px-2"
                  >
                    {stages.map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </Field>
                <Field id="last" label="Last finished tickets">
                  <Input
                    id="last"
                    name="last"
                    type="number"
                    min={1}
                    max={20}
                    defaultValue={3}
                    required
                  />
                </Field>
              </>
            )}
            <Field id="model" label="Model">
              <Input
                id="model"
                name="model"
                placeholder="as before"
                list="models"
                maxLength={200}
              />
              <datalist id="models">
                {[...new Set(quality.map(({ model }) => model))].map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </Field>
            <Field id="promptRef" label="Prompt from branch">
              <Input id="promptRef" name="promptRef" placeholder="as before" maxLength={250} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="judge" defaultChecked />
            Let an agent review each result
          </label>
          <Button type="submit" disabled={start.isPending}>
            Start
          </Button>
          {start.isError && (
            <p role="alert" className="text-destructive text-sm">
              {start.error.message}
            </p>
          )}
        </form>
      </Card>
    </section>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="space-y-1 text-sm">
      <label htmlFor={id} className="block">
        {label}
      </label>
      {children}
    </div>
  );
}

const OUTCOMES: Record<EvalItem["original"]["outcome"], string> = {
  accepted: "Accepted",
  "sent-back": "Sent back",
  cancelled: "Cancelled",
  open: "Open",
};

function Comparison({ result }: { result: Eval }) {
  const { project, stage, model, promptRef, createdAt, items } = result;
  const reviewed = items.filter(({ review }) => review !== null);
  const approved = reviewed.filter(({ review }) => review?.approved).length;
  return (
    <section aria-label={`${project}/${stage} with ${model}`}>
      <p className="mb-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <span className="font-medium">
          {project}/{stage}
        </span>
        <span>{model}</span>
        {promptRef && <span>Prompt of {promptRef}</span>}
        {reviewed.length > 0 && (
          <span>
            {approved} of {reviewed.length} approved by the agent review
          </span>
        )}
        <span className="text-muted-foreground">{formatDateTime(createdAt)}</span>
      </p>
      <Table
        head={[
          ["Ticket", cell],
          ["Before", cell],
          ["Now", cell],
          ["Cost", figure],
          ["Time", figure],
          ["Lines changed", figure],
        ]}
      >
        {items.map((item) => (
          <Item key={item.id} item={item} />
        ))}
      </Table>
    </section>
  );
}

function Item({ item }: { item: EvalItem }) {
  const { id, original, status, review, reason } = item;
  const link = "text-primary underline underline-offset-4";
  const lines = (size: EvalItem["size"]) => (size === null ? "–" : size.added + size.deleted);
  const change = (before: ReactNode, now: ReactNode) => (
    <>
      <span className="text-muted-foreground">{before} →</span> {now}
    </>
  );
  return (
    <tr className="border-b last:border-0">
      <td className={cell} title={original.title}>
        <Link
          to="/tickets/$id"
          params={{ id: original.ticket }}
          search={{ run: original.run }}
          className={link}
        >
          {original.externalId}
        </Link>
      </td>
      <td className={cell}>{OUTCOMES[original.outcome]}</td>
      <td className={cell}>
        <span className="flex items-center gap-2">
          <Link to="/tickets/$id" params={{ id }} className={link} title={reason ?? undefined}>
            {status === "cancelled"
              ? "Failed"
              : status === "done"
                ? "Finished"
                : status === "waiting"
                  ? "Waits for budget"
                  : "Working"}
          </Link>
          {review && (
            <Badge tone={review.approved ? "success" : "warning"}>
              {review.approved ? "Approved" : "Changes requested"}
              {review.comments > 0 && ` (${review.comments})`}
            </Badge>
          )}
        </span>
      </td>
      <td className={figure}>
        {change(formatCost(original.costMicroUsd), formatCost(item.costMicroUsd))}
      </td>
      <td className={figure}>{change(duration(original.seconds), duration(item.seconds))}</td>
      <td className={figure}>{change(lines(original.size), lines(item.size))}</td>
    </tr>
  );
}
