import type { Risk } from "@nightmill/core";

const MAX_PATHS = 5;
/** Agents choose the names of files: none may end the code it stands in, or start a new line. */
const code = (path: string) => `\`${path.replace(/[`\s\p{Cc}]/gu, "?")}\``;

/** The risk in Markdown, for the pull request. */
export function riskNote({ level, reasons, rated }: Risk): string {
  const lines = reasons.map(({ text, paths }) => {
    if (paths.length === 0) return `- ${text}`;
    const rest = paths.length - MAX_PATHS;
    const named = paths.slice(0, MAX_PATHS).map(code).join(", ");
    return `- ${text}: ${named}${rest > 0 ? ` and ${rest} more` : ""}`;
  });
  if (rated === undefined) return [`**Risk: ${level}**`, ...lines].join("\n");
  const said = `An agent rated it ${rated.level}: ${rated.summary}`;
  const found = lines.length === 0 ? [] : ["", "What simple rules found:", "", ...lines];
  return [`**Risk: ${level}**`, "", said, ...found].join("\n");
}
