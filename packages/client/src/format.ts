import type { LogEntry, TicketView } from "./types.js";

/** Colors only for a terminal, and never with `NO_COLOR`. */
export function painter(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env) {
  const on = stream.isTTY === true && !env.NO_COLOR && env.TERM !== "dumb";
  const paint = (code: string) => (text: string) => (on ? `\u001b[${code}m${text}\u001b[0m` : text);
  return {
    dim: paint("2"),
    bold: paint("1"),
    red: paint("31"),
    green: paint("32"),
    yellow: paint("33"),
    cyan: paint("36"),
  };
}
export type Paint = ReturnType<typeof painter>;

/**
 * Characters in text from tickets and agents that would drive the terminal or
 * hide what is shown: control characters (`\r` too, which writes over a line),
 * escape sequences, and marks that reorder text. Kept: line breaks, tabs, and
 * the colors of `painter`, and only those, so no text can make itself invisible.
 */
const UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what it removes
  /\u001b\[(?:0|1|2|31|32|33|36)m|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text as it may go to a terminal: see `UNSAFE`. */
export function printable(text: string): string {
  return text.replace(UNSAFE, (found) => (found.length > 1 ? found : ""));
}

/** What JSON leaves as it is and a terminal would act on, written as escapes. */
const UNESCAPED = /[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * JSON for scripts and records, safe to show in a terminal: it reads as the
 * same JSON, so a signed evidence package stays valid.
 */
export function json(value: unknown, indent = 2): string {
  return JSON.stringify(value, null, indent).replace(
    UNESCAPED,
    (found) => `\\u${found.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Columns padded to the widest, the last as long as it is. */
export function table(rows: string[][], visible: (text: string) => number = length): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, visible(cell));
    });
  }
  return rows
    .map((row) =>
      row
        .map((cell, index) =>
          index === row.length - 1 ? cell : cell + " ".repeat((widths[index] ?? 0) - visible(cell)),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** Characters on the screen, without the colors' codes. */
const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
export const length = (text: string) => text.replace(ESCAPES, "").length;

/** Such as `5m`, `3h`, `2d`. */
export function age(at: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export const dollars = (micro: number) => `$${(micro / 1e6).toFixed(2)}`;

export function shorten(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Where a ticket stands, in a word or two: such as `waiting at review`. */
export function where(
  ticket: Pick<TicketView, "status" | "stage" | "phase" | "environment">,
): string {
  const stage = ticket.environment ? `${ticket.stage}/${ticket.environment}` : ticket.stage;
  if (ticket.status === "done" || ticket.status === "cancelled" || stage === null) {
    return ticket.status;
  }
  // Every stage passed: a person merges its pull request.
  if (ticket.phase === "merge") return "ready to merge";
  return `${ticket.phase ?? ticket.status} at ${stage}`;
}

/** A line of a run's log, as a terminal shows it. */
export function logLine(entry: LogEntry, paint: Paint): string {
  const time = paint.dim(entry.at.slice(11, 19));
  switch (entry.kind) {
    case "message":
      return `${time} ${entry.text}`;
    case "tool":
      return `${time} ${paint.cyan(entry.name)} ${paint.dim(shorten(entry.input, 200))}`;
    case "result":
      return `${time} ${(entry.outcome === "succeeded" ? paint.green : paint.red)(`[${entry.outcome}]`)} ${entry.text}`;
    case "output":
      return entry.stream === "nightmill"
        ? `${time} ${paint.yellow(`nightmill: ${entry.text}`)}`
        : `${time} ${entry.stream === "stderr" ? paint.red(entry.text) : entry.text}`;
  }
}
