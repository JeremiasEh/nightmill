#!/usr/bin/env node
// Renders docs/*.md as the documentation pages of the website, beside the
// landing page. Links between the docs stay links between the pages; links to
// other files of the repository go to them on GitHub. Nothing is loaded from
// elsewhere, and there is no script.
//
//   node scripts/build-docs.mjs <out directory>
//     the docs of this checkout, as in CI
//   node scripts/build-docs.mjs --versions <versions.json>
//     every version at once, for the website (scripts/build-site.sh): entries
//     { label, ref, docs, out, lenient }, newest release first, `main` last;
//     the first release is also the latest
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Marked } from "marked";

const REPO = "https://github.com/JeremiasEh/nightmill";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The menu: sections, and their pages in order. Pages not named here go under "More". */
const SECTIONS = [
  [
    "Getting started",
    [
      "deployment",
      "web",
      "upgrading",
      "compatibility",
      "macos",
      "macos-app",
      "kubernetes",
      "login",
    ],
  ],
  ["The factory", ["factory", "factory-yaml", "tasks", "quality", "project-images", "mcp"]],
  [
    "Agents and hosts",
    [
      "agent-claude-code",
      "agent-codex",
      "agent-gemini-cli",
      "agent-opencode",
      "custom-agents",
      "scm-github",
      "scm-gitlab",
      "scm-bitbucket",
      "tracker-github",
      "tracker-jira",
      "tracker-linear",
      "tracker-git",
    ],
  ],
  [
    "Running it",
    ["egress", "connections", "observability", "orchestrator", "runner", "kubernetes-runner"],
  ],
  ["Reference", ["api", "cli", "assistants", "plugins", "data-model"]],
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
function target(href, names, ref) {
  if (/^([a-z]+:|#)/i.test(href)) return href;
  const [file, hash = ""] = href.split("#");
  const fragment = hash ? `#${hash}` : "";
  const name = file.replace(/\.md$/, "");
  if (file.endsWith(".md") && !file.includes("/") && names.has(name)) {
    return `${name === "index" ? "./" : `${name}.html`}${fragment}`;
  }
  // Another file of the repository: on GitHub, as of this version.
  const resolved = path.posix.normalize(path.posix.join("docs", file));
  const kind = file.endsWith("/") || !path.posix.extname(file) ? "tree" : "blob";
  return `${REPO}/${kind}/${ref}/${resolved}${fragment}`;
}

function render(markdown, names, ref) {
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
        const to = target(href, names, ref);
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

function page({ title, body, headings, nav, source, version }) {
  const contents =
    headings.length > 1
      ? `<nav class="toc" aria-label="On this page"><h2>On this page</h2><ul>${headings
          .map((h) => `<li class="d${h.depth}"><a href="#${h.id}">${h.html}</a></li>`)
          .join("")}</ul></nav>`
      : "";
  const edit = source
    ? `<p class="edit"><a href="${REPO}/blob/${version.ref}/docs/${source}" rel="noreferrer">Edit this page on GitHub</a></p>`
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
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3.5' fill='%2312151a'/%3E%3Cpath d='M4 11.2V4.8l4 4 4-4v6.4' stroke='%23f2b84b' stroke-width='1.7' fill='none' stroke-linejoin='round' stroke-linecap='round'/%3E%3C/svg%3E">
<link rel="stylesheet" href="docs.css">
</head>
<body>
<a class="skip" href="#content">Skip to the content</a>
<header class="top">
  <a class="mark" href="${version.site}"><svg class="logo" viewBox="0 0 16 16" aria-hidden="true"><rect width="16" height="16" rx="3.5" fill="#12151a" stroke="#2e3440" stroke-width=".6"/><path d="M4 11.2V4.8l4 4 4-4v6.4" stroke="#f2b84b" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"/></svg>nightmill</a>
  <a href="./">docs</a>
  ${version.menu}
  <span class="grow"></span>
  <a href="${version.site}#install">Install</a>
  <a href="${REPO}" rel="noreferrer">GitHub</a>
</header>
<div class="layout">
<nav class="menu" aria-label="Documentation">${nav}</nav>
<details class="menu-small">
<summary>All pages</summary>
<nav aria-label="Documentation, all pages">${nav}</nav>
</details>
<main id="content">
${version.note}
${body}
${edit}
</main>
${contents}
</div>
<footer class="legal">
  <a href="${version.site}legal-notice.html">Legal notice</a>
  <a href="${version.site}privacy.html">Privacy</a>
  <a href="${version.site}terms.html">Terms</a>
</footer>
</body>
</html>
`;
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

function overview(pages, site) {
  const named = new Set(SECTIONS.flatMap(([, list]) => list));
  const rest = [...pages.keys()].filter((name) => !named.has(name)).sort();
  const cards = [...SECTIONS, ...(rest.length > 0 ? [["More", rest]] : [])]
    .map(([title, list]) => {
      const items = list
        .filter((name) => pages.has(name))
        .map((name) => {
          const { title: pageTitle, markdown } = pages.get(name);
          const inline = new Marked().parseInline(summary(markdown));
          return `<a class="card" href="${name}.html"><b>${escapeHtml(pageTitle)}</b><span>${inline.replace(/<\/?a[^>]*>/g, "")}</span></a>`;
        })
        .join("\n");
      return `<h2>${escapeHtml(title)}</h2>\n<div class="cards">${items}</div>`;
    })
    .join("\n");
  return `<h1>Documentation</h1>
<p class="lead">How to install nightmill, set it up, and describe the pipeline of each project. New here? Start with <a href="deployment.html">Deployment</a>, or <a href="${site}#install">install it</a> from the website.</p>
${cards}`;
}

async function readPages(docs) {
  const files = (await readdir(docs)).filter((file) => file.endsWith(".md")).sort();
  const pages = new Map();
  for (const file of files) {
    const markdown = await readFile(path.join(docs, file), "utf8");
    const title = (markdown.match(/^# (.+)$/m)?.[1] ?? file)
      .replace(/`/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    pages.set(file.replace(/\.md$/, ""), { file, markdown, title });
  }
  return pages;
}

/**
 * The version menu and the note above old or unreleased docs, for one page.
 * `all` are every version's label, where it is, and its pages.
 */
function versionBits(current, all, name, out) {
  if (all.length < 2) return { menu: "", note: "" };
  const latest = all[0];
  const link = (version) => {
    const dir = path.relative(out, version.out) || ".";
    const file = version.pages.has(name) ? `${name}.html` : "";
    return `${dir}/${file}`.replace(/^\.\//, "");
  };
  const items = all
    .filter((version) => !version.alias)
    .map((version) => {
      const here = version.label === current.label ? ' aria-current="true"' : "";
      const text = version.label === latest.label ? `${version.label} (latest)` : version.label;
      return `<li><a href="${escapeHtml(link(version) || "./")}"${here}>${escapeHtml(text)}</a></li>`;
    })
    .join("");
  const menu = `<details class="versions"><summary>${escapeHtml(current.label)}</summary><ul>${items}</ul></details>`;
  let note = "";
  const toLatest = `<a href="${escapeHtml(link(latest) || "./")}">the latest, ${escapeHtml(latest.label)}</a>`;
  if (current.label === "main") {
    note = `<p class="note">These docs are of the next release, as on main: some of it may not be released yet. See those of ${toLatest}.</p>`;
  } else if (current.label !== latest.label) {
    note = `<p class="note">These docs are of nightmill ${escapeHtml(current.label)}. See those of ${toLatest}.</p>`;
  }
  return { menu, note };
}

/** Builds one version's pages into `version.out`. Returns the links that lead nowhere. */
async function build(version, all) {
  const { pages, out } = version;
  const names = new Set(pages.keys());
  const site = `${path.relative(out, version.site) || "."}/`.replace(/^\.\//, "./");
  await mkdir(out, { recursive: true });
  const write = async (name, html) => writeFile(path.join(out, `${name}.html`), html);
  for (const [name, { file, markdown, title }] of pages) {
    const { body, headings } = render(markdown, names, version.ref);
    const bits = versionBits(version, all, name, out);
    await write(
      name,
      page({
        title,
        body,
        headings,
        nav: menu(pages, name),
        source: file,
        version: { ...version, ...bits, site },
      }),
    );
  }
  const bits = versionBits(version, all, "", out);
  await write(
    "index",
    page({
      title: "Documentation",
      body: overview(pages, site),
      headings: [],
      nav: menu(pages, ""),
      source: "",
      version: { ...version, ...bits, site },
    }),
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
      if (/^([a-z]+:|\.\.?\/)/i.test(href) || href.includes("/")) continue;
      const [to, hash] = href.split("#");
      const target = to === "" ? file : to;
      const known = ids.get(target);
      if (!known || (hash && !known.ids.has(decodeURIComponent(hash)))) {
        broken.push(`${file}: ${href}`);
      }
    }
  }
  return broken;
}

const { values, positionals } = parseArgs({
  options: { versions: { type: "string" } },
  allowPositionals: true,
});
const entries = values.versions
  ? JSON.parse(await readFile(values.versions, "utf8"))
  : [
      {
        label: "main",
        ref: "main",
        docs: path.join(root, "docs"),
        out: positionals[0] ?? path.join(root, "_site", "docs"),
      },
    ];
const all = [];
for (const entry of entries) {
  const out = path.resolve(entry.out);
  all.push({
    ...entry,
    out,
    // The website's root: two levels up from docs/<version>/, one from docs/.
    site: path.resolve(entry.site ?? path.join(out, "..")),
    pages: await readPages(path.resolve(entry.docs)),
  });
}
let failed = false;
for (const version of all) {
  const broken = await build(version, all);
  if (broken.length > 0) {
    // Released docs stay as they were released; only the current ones must be whole.
    const say = version.lenient ? console.warn : console.error;
    say(`build-docs: ${version.label}: broken links (from docs/*.md)\n  ${broken.join("\n  ")}`);
    if (!version.lenient) failed = true;
  }
  console.log(
    `build-docs: ${version.label}: ${version.pages.size} pages in ${path.relative(process.cwd(), version.out) || "."}`,
  );
}
if (failed) process.exit(1);
