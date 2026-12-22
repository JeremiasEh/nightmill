#!/usr/bin/env node
// Renders docs/*.md as the documentation pages of the website, beside the
// landing page: node scripts/build-docs.mjs <out directory>. Links between the
// docs stay links between the pages; links to other files of the repository
// go to them on GitHub. Nothing is loaded from elsewhere, and there is no script.
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const REPO = "https://github.com/JeremiasEh/nightmill";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const docs = path.join(root, "docs");
const out = path.resolve(process.argv[2] ?? path.join(root, "_site", "docs"));

/** The menu: sections, and their pages in order. Pages not named here go under "More". */
const SECTIONS = [
  ["Getting started", ["deployment", "web", "upgrading", "macos", "kubernetes", "login"]],
  ["The factory", ["factory", "factory-yaml", "tasks", "quality", "project-images", "mcp"]],
  [
    "Agents and hosts",
    [
      "agent-claude-code",
      "agent-opencode",
      "scm-github",
      "scm-gitlab",
      "tracker-github",
      "tracker-jira",
      "tracker-git",
    ],
  ],
  ["Running it", ["egress", "observability", "orchestrator", "runner", "kubernetes-runner"]],
  ["Reference", ["api", "plugins", "data-model"]],
];

const escapeHtml = (text) =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

/** As GitHub makes heading anchors, so that links such as `deployment.md#nightmillyaml` keep working. */
function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text
      .toLowerCase()
      .trim()
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

/** Where a link of a doc goes on the website. */
function target(href, names) {
  if (/^([a-z]+:|#)/i.test(href)) return href;
  const [file, hash = ""] = href.split("#");
  const fragment = hash ? `#${hash}` : "";
  const name = file.replace(/\.md$/, "");
  if (file.endsWith(".md") && !file.includes("/") && names.has(name)) {
    return `${name === "index" ? "./" : `${name}.html`}${fragment}`;
  }
  // Another file of the repository: on GitHub, as of main.
  const resolved = path.posix.normalize(path.posix.join("docs", file));
  const kind = file.endsWith("/") || !path.posix.extname(file) ? "tree" : "blob";
  return `${REPO}/${kind}/main/${resolved}${fragment}`;
}

function render(markdown, names) {
  const slug = slugger();
  const headings = [];
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        const id = slug(
          html
            .replace(/<[^>]+>/g, "")
            .replace(/&amp;/g, "&")
            .replace(/&[a-z#0-9]+;/g, ""),
        );
        if (depth === 2 || depth === 3)
          headings.push({ depth, id, html: html.replace(/<\/?a[^>]*>/g, "") });
        if (depth === 1) return `<h1>${html}</h1>\n`;
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const to = target(href, names);
        const external = /^https?:/.test(to) ? ' rel="noreferrer"' : "";
        const titled = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(to)}"${titled}${external}>${this.parser.parseInline(tokens)}</a>`;
      },
    },
  });
  // Wide tables scroll on their own, not the page.
  const body = marked
    .parse(markdown)
    .replace(/<table>/g, '<div class="table"><table>')
    .replace(/<\/table>/g, "</table></div>");
  return { body, headings };
}

function menu(pages, current) {
  const named = new Set(SECTIONS.flatMap(([, list]) => list));
  const more = [...pages.keys()].filter((name) => !named.has(name)).sort();
  const sections = [...SECTIONS, ...(more.length > 0 ? [["More", more]] : [])];
  return sections
    .map(([title, list]) => {
      const items = list
        .filter((name) => pages.has(name))
        .map((name) => {
          const here = name === current ? ' aria-current="page"' : "";
          return `<li><a href="${name}.html"${here}>${escapeHtml(pages.get(name).title)}</a></li>`;
        })
        .join("");
      return `<h2>${escapeHtml(title)}</h2><ul>${items}</ul>`;
    })
    .join("\n");
}

function page({ title, body, headings, nav, source }) {
  const contents =
    headings.length > 1
      ? `<nav class="toc" aria-label="On this page"><h2>On this page</h2><ul>${headings
          .map((h) => `<li class="d${h.depth}"><a href="#${h.id}">${h.html}</a></li>`)
          .join("")}</ul></nav>`
      : "";
  const edit = source
    ? `<p class="edit"><a href="${REPO}/blob/main/docs/${source}" rel="noreferrer">Edit this page on GitHub</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — nightmill docs</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark">
<link rel="stylesheet" href="docs.css">
</head>
<body>
<a class="skip" href="#content">Skip to the content</a>
<header class="top">
  <a class="mark" href="../"><b>›</b> nightmill</a>
  <a href="./">docs</a>
  <span class="grow"></span>
  <a href="../#install">Install</a>
  <a href="${REPO}" rel="noreferrer">GitHub</a>
</header>
<div class="layout">
<nav class="menu" aria-label="Documentation">${nav}</nav>
<details class="menu-small">
<summary>All pages</summary>
<nav aria-label="Documentation, all pages">${nav}</nav>
</details>
<main id="content">
${body}
${edit}
</main>
${contents}
</div>
</body>
</html>
`;
}

const files = (await readdir(docs)).filter((file) => file.endsWith(".md")).sort();
const pages = new Map();
for (const file of files) {
  const markdown = await readFile(path.join(docs, file), "utf8");
  const title = (markdown.match(/^# (.+)$/m)?.[1] ?? file)
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  pages.set(file.replace(/\.md$/, ""), { file, markdown, title });
}
const names = new Set(pages.keys());

await mkdir(out, { recursive: true });
for (const [name, { file, markdown, title }] of pages) {
  const { body, headings } = render(markdown, names);
  const html = page({ title, body, headings, nav: menu(pages, name), source: file });
  await writeFile(path.join(out, `${name}.html`), html);
}

// The start page: every page by section, with the first sentence of each.
const summary = (markdown) => {
  const paragraph = markdown
    .split(/\n\s*\n/)
    .find((block) => !/^\s*(#|```|\||[-*] |>|<|\d+\.)/.test(block));
  const text = (paragraph ?? "")
    .replace(/\s+/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_]/g, "");
  const sentence = text.match(/^.+?[.:](\s|$)/)?.[0] ?? text;
  return sentence.trim();
};
const named = new Set(SECTIONS.flatMap(([, list]) => list));
const rest = [...names].filter((name) => !named.has(name)).sort();
const overview = [...SECTIONS, ...(rest.length > 0 ? [["More", rest]] : [])]
  .map(([title, list]) => {
    const cards = list
      .filter((name) => pages.has(name))
      .map((name) => {
        const { title: pageTitle, markdown } = pages.get(name);
        const inline = new Marked().parseInline(summary(markdown));
        return `<a class="card" href="${name}.html"><b>${escapeHtml(pageTitle)}</b><span>${inline.replace(/<\/?a[^>]*>/g, "")}</span></a>`;
      })
      .join("\n");
    return `<h2>${escapeHtml(title)}</h2>\n<div class="cards">${cards}</div>`;
  })
  .join("\n");
const start = `<h1>Documentation</h1>
<p class="lead">How to install nightmill, set it up, and describe the pipeline of each project. New here? Start with <a href="deployment.html">Deployment</a>, or <a href="../#install">install it</a> from the website.</p>
${overview}`;
await writeFile(
  path.join(out, "index.html"),
  page({ title: "Documentation", body: start, headings: [], nav: menu(pages, ""), source: "" }),
);
await copyFile(path.join(root, "scripts", "docs.css"), path.join(out, "docs.css"));

// Every link between the pages must reach its page and its heading.
const built = (await readdir(out)).filter((file) => file.endsWith(".html"));
const ids = new Map();
for (const file of built) {
  const html = await readFile(path.join(out, file), "utf8");
  ids.set(file, { html, ids: new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])) });
}
const broken = [];
for (const [file, { html }] of ids) {
  for (const [, href] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
    if (/^([a-z]+:|\.\.\/)/i.test(href)) continue;
    const [to, hash] = href.split("#");
    const page = to === "" ? file : to === "./" ? "index.html" : to;
    const known = ids.get(page);
    if (!known || (hash && !known.ids.has(decodeURIComponent(hash))))
      broken.push(`${file}: ${href}`);
  }
}
if (broken.length > 0) {
  console.error(`build-docs: broken links (from docs/*.md)\n  ${broken.join("\n  ")}`);
  process.exit(1);
}
console.log(`build-docs: ${pages.size} pages in ${path.relative(process.cwd(), out) || "."}`);
