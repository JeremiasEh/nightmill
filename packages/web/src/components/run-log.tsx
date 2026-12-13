import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { formatTime } from "../lib/format.js";
import { type NumberedEntry, type RunLogState, useRunLog } from "../lib/use-run-log.js";
import { cn } from "../lib/utils.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";

/** Long logs have tens of thousands of entries, too many to show at once. */
const PAGE = 500;

const STATUS: Record<RunLogState["status"], string> = {
  loading: "Loading…",
  live: "Live",
  ended: "Complete",
  deleted: "Deleted",
  failed: "Not available",
};

/** Mount it anew (`key`) for another run. */
export function RunLog({ runId, onUnauthorized }: { runId: string; onUnauthorized: () => void }) {
  const { entries, status, error } = useRunLog(runId, onUnauthorized);
  const [shown, setShown] = useState(PAGE);
  const box = useRef<HTMLElement>(null);
  // Follows the end of the log until someone scrolls up.
  const following = useRef(true);
  const onScroll = useCallback(() => {
    const element = box.current;
    if (element === null) return;
    following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new entries make the box taller
  useLayoutEffect(() => {
    if (box.current !== null && following.current) box.current.scrollTop = box.current.scrollHeight;
  }, [entries]);

  const hidden = Math.max(0, entries.length - shown);
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b px-3 py-2 text-xs">
        <span className="flex items-center gap-2 text-muted-foreground">
          {status === "live" && <span className="size-2 animate-pulse rounded-full bg-success" />}
          {STATUS[status]}
        </span>
        {error !== null && (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        )}
      </div>
      <section
        ref={box}
        onScroll={onScroll}
        aria-label="Run log"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: lets the keyboard scroll it
        tabIndex={0}
        className="max-h-[70vh] space-y-2 overflow-auto p-3 text-sm"
      >
        {hidden > 0 && (
          <Button
            variant="outline"
            className="w-full"
            onClick={() => setShown((count) => count + PAGE)}
          >
            Show earlier entries ({hidden} hidden)
          </Button>
        )}
        {entries.length === 0 && <Empty status={status} />}
        {entries.slice(hidden).map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </section>
    </Card>
  );
}

function Empty({ status }: { status: RunLogState["status"] }) {
  const text =
    status === "deleted"
      ? "This log was deleted because of its age."
      : status === "live"
        ? "Nothing yet. The sandbox may still be starting."
        : status === "ended"
          ? "This run left no log."
          : null;
  return text && <p className="text-muted-foreground">{text}</p>;
}

function Entry({ entry }: { entry: NumberedEntry }) {
  return (
    <div className="flex gap-3">
      <time
        dateTime={entry.at}
        className="shrink-0 pt-0.5 font-mono text-muted-foreground text-xs tabular-nums"
      >
        {formatTime(entry.at)}
      </time>
      <div className="min-w-0 flex-1">
        <Content entry={entry} />
      </div>
    </div>
  );
}

const TEXT = "whitespace-pre-wrap break-words";

function Content({ entry }: { entry: NumberedEntry }) {
  switch (entry.kind) {
    case "message":
      return <p className={TEXT}>{entry.text}</p>;
    case "tool":
      return (
        <details className="font-mono text-xs">
          <summary className="cursor-pointer truncate text-muted-foreground">
            <span className="font-semibold text-info">{entry.name}</span> {entry.input}
          </summary>
          <pre className={cn(TEXT, "mt-1 rounded-md bg-muted p-2")}>{indented(entry.input)}</pre>
        </details>
      );
    case "result":
      return (
        <div className="rounded-md border p-2">
          <p className="font-medium text-muted-foreground text-xs">Result: {entry.outcome}</p>
          <p className={TEXT}>{entry.text}</p>
        </div>
      );
    case "output":
      return (
        <pre
          className={cn(
            TEXT,
            "font-mono text-xs",
            entry.stream === "stderr" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {entry.text}
        </pre>
      );
  }
}

/** The input of a tool for reading; the server may have cut it off. */
function indented(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2).replaceAll("\\n", "\n");
  } catch {
    return json;
  }
}
