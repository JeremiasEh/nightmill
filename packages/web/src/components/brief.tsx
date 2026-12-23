import type { Changes, TicketDetailView } from "@nightmill/server/api";
import type { ReactNode } from "react";
import { ExternalLink } from "./external-link.js";
import { Card } from "./ui/card.js";

/** The first sentence of what the agent says, for a glance. */
export function firstSentence(text: string): string {
  const line =
    text
      .trim()
      .split(/\n\s*\n/)[0]
      ?.replace(/\s+/g, " ") ?? "";
  const sentence = line.match(/^.{20,}?[.!?](\s|$)/)?.[0] ?? line;
  return sentence.length > 240 ? `${sentence.slice(0, 237).trimEnd()}…` : sentence.trim();
}

/** How each stage before this one ended: its last run. */
function stagesSoFar(ticket: TicketDetailView): { name: string; ok: boolean }[] {
  const order = ticket.pipeline?.map(({ name }) => name) ?? [];
  const current = ticket.stage === null ? order.length : order.indexOf(ticket.stage);
  const last = new Map<string, boolean>();
  for (const run of ticket.runs) {
    const stage = run.stage.split(".")[0] ?? run.stage;
    if (run.status === "succeeded" || run.status === "failed") {
      last.set(stage, run.status === "succeeded");
    }
  }
  return order
    .slice(0, current < 0 ? order.length : current + 1)
    .filter((name) => last.has(name))
    .map((name) => ({ name, ok: last.get(name) ?? false }));
}

/**
 * What a reviewer should know first, in half a minute: what the change does,
 * how big and how risky it is, what checked it, and where to look at it.
 */
export function Brief({ ticket, changes }: { ticket: TicketDetailView; changes: Changes }) {
  const { review } = changes;
  // The work in the project's other repositories is part of the change.
  const files = [...changes.files, ...changes.related.flatMap(({ files: theirs }) => theirs)];
  const repositories = changes.related.length + 1;
  const quiet = files.filter(({ quiet }) => quiet !== null).length;
  const added = files.reduce((all, file) => all + file.added, 0);
  const deleted = files.reduce((all, file) => all + file.deleted, 0);
  const criteria = review?.criteria ?? [];
  const met = criteria.filter(({ met }) => met === "yes").length;
  const untested = criteria.filter(({ tests }) => tests !== undefined && tests.length === 0).length;
  const stages = stagesSoFar(ticket);
  const facts: { label: string; value: ReactNode }[] = [];
  if (ticket.summary) facts.push({ label: "What", value: firstSentence(ticket.summary) });
  facts.push({
    label: "Size",
    value: `${files.length} ${files.length === 1 ? "file" : "files"}, +${added} −${deleted}${
      repositories > 1 ? ` in ${repositories} repositories` : ""
    }${quiet > 0 ? `; ${quiet} most likely not worth a look` : ""}`,
  });
  if (ticket.risk) {
    const reason = ticket.risk.rated?.summary ?? ticket.risk.reasons[0]?.text;
    facts.push({
      label: "Risk",
      value: `${ticket.risk.level}${reason ? `: ${reason}` : ""}`,
    });
  }
  if (stages.length > 0) {
    facts.push({
      label: "So far",
      value: stages.map(({ name, ok }) => `${name} ${ok ? "✓" : "✗"}`).join(" · "),
    });
  }
  if (review) {
    facts.push({
      label: review.check ?? (review.verification ? "Criteria" : "Agent review"),
      value:
        criteria.length > 0
          ? `${met} of ${criteria.length} acceptance criteria met${
              untested > 0 ? `; ${untested} checked by no test` : ""
            }`
          : review.approved
            ? "approved"
            : `sent back with ${review.feedback.length} ${review.feedback.length === 1 ? "remark" : "remarks"}`,
    });
  }
  return (
    <Card className="p-4 text-sm" aria-label="In short">
      <h2 className="mb-2 font-medium">In short</h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {facts.map(({ label, value }) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
        {(ticket.previews ?? []).map(({ environment, url }) => (
          <div key={environment} className="contents">
            <dt className="text-muted-foreground">Preview</dt>
            <dd className="min-w-0 break-all">
              <ExternalLink href={url}>{url}</ExternalLink>{" "}
              <span className="text-muted-foreground">({environment})</span>
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
