import type { Risk } from "@nightmill/core";

const MAX_PATHS = 5;
/** Agents choose the names of files: none may end the code it stands in, or start a new line. */
const code = (path: string) => `\`${path.replace(/[`\s\p{Cc}]/gu, "?")}\``;

/** The risk in Markdown, for the pull request. */
export function riskNote({ level, reasons }: Risk): string {
  const lines = reasons.map(({ text, paths }) => {
    const rest = paths.length - MAX_PATHS;
    const named = paths.slice(0, MAX_PATHS).map(code).join(", ");
    return `- ${text}: ${named}${rest > 0 ? ` and ${rest} more` : ""}`;
  });
  return [`**Risk: ${level}**`, ...lines].join("\n");
}
