/**
 * Acceptance criteria: the list under "Acceptance criteria" in a ticket or in
 * a document an earlier stage delivered, such as a story. Later stages are
 * told to meet them, and agent reviews check exactly them.
 */

/** More would not be read, nor checked one by one. */
export const MAX_CRITERIA = 20;
const MAX_LENGTH = 500;

/** A heading, or a line of its own such as `- **Acceptance criteria:**`. */
const TITLE = /^\s*(?:#{1,6}\s+|[-*+]\s+)?(?:\*\*|__)?acceptance criteria:?(?:\*\*|__)?:?\s*$/i;
const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The criteria in a Markdown text, in their order; none if it has no such list. */
export function acceptanceCriteria(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => TITLE.test(line));
  if (start < 0) return [];
  const title = lines[start] ?? "";
  // Under a list item, the criteria are the items below it, indented further.
  const below = /^\s*[-*+]\s/.test(title) ? indentOf(title) : -1;
  const items: string[] = [];
  let level: number | undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    if (line.trimStart().startsWith("#")) break;
    const item = ITEM.exec(line);
    const indent = indentOf(line);
    if (item) {
      if (indent <= below) break;
      level ??= indent;
      if (indent <= level || items.length === 0) items.push((item[2] ?? "").trim());
      else items[items.length - 1] += `; ${(item[2] ?? "").trim()}`;
      continue;
    }
    // A line that goes on with the last item.
    if (items.length > 0 && level !== undefined && indent > level) {
      items[items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    break;
  }
  return items
    .filter((text) => text !== "")
    .slice(0, MAX_CRITERIA)
    .map((text) => (text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text));
}

/** What a run is told about them. `from` says where they are, such as a file. */
export function criteriaNote(criteria: string[], from: string): string {
  return [
    "## Acceptance criteria",
    `The ticket is done when each of these holds (${from}). Make sure each one does, and check it where you can, such as with a test:`,
    criteria.map((text, index) => `${index + 1}. ${text}`).join("\n"),
  ].join("\n\n");
}
