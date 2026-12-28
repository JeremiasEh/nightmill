#!/usr/bin/env node
// Writes the licence notices of the code that a build bundles: the packages of
// a workspace package (its npm dependencies, development ones included, since
// a bundle such as the web interface's is built from them) and, for the Mac
// app, the Rust crates it links. MIT, BSD, ISC and Apache licences ask that
// their notice go with every copy; this file is that notice.
//   node scripts/third-party-notices.mjs <out> --npm <package>... [--cargo <Cargo.toml> --platform <target>...]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [out, ...args] = process.argv.slice(2);
if (!out) {
  console.error(
    "usage: third-party-notices.mjs <out> --npm <package>... [--cargo <Cargo.toml> --platform <target>...]",
  );
  process.exit(2);
}
const npm = [];
let cargo = null;
const platforms = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--npm") npm.push(args[++i]);
  else if (args[i] === "--cargo") cargo = args[++i];
  else if (args[i] === "--platform") platforms.push(args[++i]);
  else throw new Error(`unknown argument: ${args[i]}`);
}

const LICENCE_FILE = /^(licen[cs]e|copying|notice)(\.|-|$)/i;
/** The licence texts in a package's folder, in a fixed order. */
const texts = (folder) => {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => LICENCE_FILE.test(name))
    .sort()
    .map((name) => readFileSync(join(folder, name), "utf8").trim());
};

/** name@version → { name, version, license, texts } */
const entries = new Map();
const add = (name, version, license, folder) => {
  const key = `${name}@${version}`;
  if (entries.has(key) || name.startsWith("@nightmill/") || name.startsWith("nightmill")) return;
  entries.set(key, { name, version, license: license || "unknown", texts: texts(folder) });
};

for (const pkg of npm) {
  const listed = JSON.parse(
    execFileSync("pnpm", ["--filter", pkg, "licenses", "list", "--json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  for (const [license, packages] of Object.entries(listed)) {
    for (const p of packages) {
      for (const [i, version] of p.versions.entries()) {
        add(p.name, version, license, p.paths[i] ?? p.paths[0]);
      }
    }
  }
}

if (cargo) {
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      [
        "metadata",
        "--format-version",
        "1",
        "--manifest-path",
        cargo,
        // Only the crates linked for these targets, such as the Mac's.
        ...platforms.flatMap((platform) => ["--filter-platform", platform]),
      ],
      {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "inherit"],
      },
    ),
  );
  const members = new Set(metadata.workspace_members);
  const used = new Set(metadata.resolve.nodes.map((node) => node.id));
  for (const p of metadata.packages) {
    if (members.has(p.id) || !used.has(p.id)) continue;
    add(p.name, p.version, p.license, dirname(p.manifest_path));
  }
}

const sorted = [...entries.values()].sort((a, b) =>
  a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
);
const rule = "-".repeat(72);
const body = sorted
  .map((e) =>
    [
      `${e.name} ${e.version}`,
      `License: ${e.license}`,
      "",
      e.texts.length
        ? e.texts.join("\n\n")
        : "(no licence file in the package; see its licence above)",
    ].join("\n"),
  )
  .join(`\n\n${rule}\n\n`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  `Third-party notices\n\nnightmill is licensed under the Apache License 2.0. It includes the following\nsoftware, under their own licences.\n\n${rule}\n\n${body}\n`,
);
console.log(`third-party notices: ${sorted.length} packages in ${out}`);
