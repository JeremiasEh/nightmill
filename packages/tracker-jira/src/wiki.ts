/**
 * nightmill's comments are Markdown; Jira's REST API v2 takes its own wiki
 * markup. This covers what nightmill writes: paragraphs, headings, lists,
 * code, links, bold and italic. Anything else stays as it is.
 */
export function markdownToWiki(markdown: string): string {
  const out: string[] = [];
  let fence = false;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      out.push(fence ? "{code}" : `{code${codeLanguage(line)}}`);
      fence = !fence;
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      out.push(`h${(heading[1] as string).length}. ${inline(heading[2] as string)}`);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const depth = Math.floor((item[1] as string).replace(/\t/g, "  ").length / 2) + 1;
      const mark = /\d/.test(item[2] as string) ? "#" : "*";
      out.push(`${mark.repeat(depth)} ${inline(item[3] as string)}`);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    out.push(quote ? `bq. ${inline(quote[1] as string)}` : inline(line));
  }
  if (fence) out.push("{code}");
  return out.join("\n");
}

function codeLanguage(line: string): string {
  const language = /```\s*([\w+-]+)/.exec(line)?.[1];
  return language ? `:${language}` : "";
}

/** Inline code first, so that nothing inside it is changed. */
function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `{{${part.slice(1, -1)}}}`;
      // Bold is `*` in Jira and italic `_`: bold is set aside while single stars become italic.
      return part
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "[$1|$2]")
        .replace(/\*\*([^*]+)\*\*/g, "\u0000$1\u0000")
        .replace(/\*([^*\s][^*]*)\*/g, "_$1_")
        .replaceAll("\u0000", "*");
    })
    .join("");
}
