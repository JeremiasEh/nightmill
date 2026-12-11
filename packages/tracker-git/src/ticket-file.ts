import { parseDocument } from "yaml";
import { z } from "zod";

/** A ticket's id is its file name without `.md`: also part of its branch name. */
export const TICKET_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export const TICKET_STATES = ["open", "draft", "closed"] as const;
export type TicketState = (typeof TICKET_STATES)[number];

const Frontmatter = z.strictObject({
  title: z.string().trim().min(1).max(200),
  /** `open`: for nightmill. `draft`: not yet. `closed`: done or dropped. */
  state: z.enum(TICKET_STATES).default("open"),
  labels: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
});

export interface TicketFile {
  id: string;
  title: string;
  state: TicketState;
  labels: string[];
  body: string;
}

export class TicketFileError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(`${file}: ${message}`);
    this.name = "TicketFileError";
  }
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Reads a ticket file:
 *
 * ```md
 * ---
 * title: Add a health endpoint
 * state: open
 * labels: [api]
 * ---
 * What it should do, in Markdown.
 * ```
 */
export function parseTicketFile(file: string, text: string): TicketFile {
  if (!file.endsWith(".md")) throw new TicketFileError(file, "a ticket file ends in `.md`");
  const id = file.slice(0, -".md".length);
  if (!TICKET_ID.test(id)) {
    throw new TicketFileError(
      file,
      "use lowercase letters, digits and `-` for the file name, such as `0012-health-endpoint.md`",
    );
  }
  const match = FENCE.exec(text);
  if (match === null) {
    throw new TicketFileError(file, "starts with frontmatter between `---` lines");
  }
  const doc = parseDocument(match[1] as string, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    throw new TicketFileError(file, `invalid frontmatter: ${doc.errors[0]?.message}`);
  }
  const parsed = Frontmatter.safeParse(doc.toJS() ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new TicketFileError(file, `${issue?.path.join(".") || "frontmatter"}: ${issue?.message}`);
  }
  return { id, ...parsed.data, body: text.slice(match[0].length).trim() };
}
