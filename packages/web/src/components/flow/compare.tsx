import type { PoliciesView } from "@nightmill/server/api";
import { useState } from "react";
import { flowChanges } from "../../lib/flow-diff.js";
import type { FlowDraft } from "../../lib/flow-model.js";

type LibraryFlow = PoliciesView["flows"][number];

const draftOf = (content: {
  stages: Record<string, unknown>;
  edges: unknown[] | null;
}): FlowDraft => ({
  stages: content.stages as FlowDraft["stages"],
  ...(content.edges !== null && { edges: content.edges }),
});

/** Two versions of a flow, or a version and the draft: what changed, in words and line by line. */
export function FlowCompare({ flow }: { flow: LibraryFlow }) {
  const entries = [
    ...flow.versions.map((version) => ({
      key: String(version.version),
      label: `@${version.version}`,
      content: version,
    })),
    ...(flow.draft ? [{ key: "draft", label: "the draft", content: flow.draft }] : []),
  ];
  const [before, setBefore] = useState(entries.at(-2)?.key ?? "");
  const [after, setAfter] = useState(entries.at(-1)?.key ?? "");
  const [one, other] = [
    entries.find(({ key }) => key === before),
    entries.find(({ key }) => key === after),
  ];
  const changes =
    one && other ? flowChanges(draftOf(one.content), draftOf(other.content)) : undefined;
  const choose = (label: string, value: string, set: (value: string) => void) => (
    <label className="flex items-center gap-2">
      <span>{label}</span>
      <select
        className="h-8 rounded-md border border-border bg-card px-2"
        value={value}
        onChange={(event) => set(event.target.value)}
      >
        {entries.map(({ key, label: name }) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <li>
        {title}: {items.join("; ")}
      </li>
    );
  return (
    <div className="mt-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap gap-3">
        {choose("From", before, setBefore)}
        {choose("to", after, setAfter)}
      </div>
      {changes && (
        <>
          <ul className="mt-2 list-disc pl-5">
            {list("Stages added", changes.added)}
            {list("Stages removed", changes.removed)}
            {list("Stages changed", changes.changed)}
            {list("Ways added", changes.waysAdded)}
            {list("Ways removed", changes.waysRemoved)}
            {changes.lines.every(({ kind }) => kind === "same") && <li>Nothing changed.</li>}
          </ul>
          <p className="mt-2 text-muted-foreground text-xs">
            {one?.label} to {other?.label}, line by line:
          </p>
          <pre className="mt-1 max-h-96 overflow-auto font-mono text-xs">
            {changes.lines.map((line, index) => (
              <div
                // Lines repeat; their place is what tells them apart.
                // biome-ignore lint/suspicious/noArrayIndexKey: see above
                key={index}
                className={
                  line.kind === "added"
                    ? "bg-success/10 text-success"
                    : line.kind === "removed"
                      ? "bg-destructive/10 text-destructive"
                      : "text-muted-foreground"
                }
              >
                {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                {line.text}
              </div>
            ))}
          </pre>
        </>
      )}
    </div>
  );
}
