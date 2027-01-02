import { parseArgs } from "node:util";
import {
  type LoadedPack,
  type PackContent,
  packChanges,
  SettingsError,
  type SettingsStore,
} from "@nightmill/server";
import { UsageError } from "./commands.js";

export interface PackEnvironment {
  store: SettingsStore;
  /** The packs the settings name, as the server read them. */
  loaded: () => Promise<LoadedPack[]>;
  read: (
    name: string,
    repository: string,
    ref: string,
    scm: string | undefined,
  ) => Promise<{ commit: string; content: PackContent }>;
  tags: (
    repository: string,
    scm: string | undefined,
  ) => Promise<{ name: string; commit: string }[]>;
  write: (text: string) => void;
}

const USE = "use: nightmill pack list|tags <name>|update <name> <tag or commit> [--dry-run]";

/** Runs `nightmill pack …`: the stage packs, and which tag of each counts. */
export async function runPackCommand(args: string[], env: PackEnvironment): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: { "dry-run": { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [command, name, ref, ...rest] = positionals;
  const { store, write } = env;
  if (rest.length > 0) throw new UsageError(USE);
  if (command === "list") {
    const packs = await env.loaded();
    if (packs.length === 0) write("No stage packs.\n");
    for (const pack of packs) {
      const what = pack.content
        ? `${pack.commit?.slice(0, 12)}: ${Object.keys(pack.content.stages).length} stages, ${Object.keys(pack.content.flows).length} flows`
        : pack.problem;
      write(`${pack.name}  ${pack.repository} @ ${pack.ref}  ${what}\n`);
    }
    return;
  }
  if (command !== "tags" && command !== "update") throw new UsageError(USE);
  if (name === undefined) throw new UsageError(USE);
  const { config, sources, locked } = await store.load();
  const pack = config.policies.packs[name];
  if (pack === undefined) throw new UsageError(`there is no stage pack ${name}`);
  if (command === "tags") {
    for (const tag of await env.tags(pack.repository, pack.scm)) {
      write(`${tag.name}${tag.name === pack.ref ? "  (now)" : ""}  ${tag.commit.slice(0, 12)}\n`);
    }
    return;
  }
  if (ref === undefined) throw new UsageError(USE);
  if (locked || sources.policies === "file") {
    throw new UsageError("nightmill.yaml sets `policies`: change the pack's ref there");
  }
  const now = (await env.loaded()).find((loaded) => loaded.name === name)?.content;
  const { commit, content } = await env.read(name, pack.repository, ref, pack.scm);
  const changes = packChanges(now, content);
  if (changes.length === 0) write(`Nothing changes in the library at ${ref}.\n`);
  for (const change of changes) write(`${change.kind} ${name}/${change.name}: ${change.change}\n`);
  if (values["dry-run"]) return;
  const latest = await store.latest();
  const document = latest?.document ?? {};
  const policies = (document.policies ?? {}) as Record<string, unknown>;
  const packs = (policies.packs ?? {}) as Record<string, unknown>;
  try {
    const version = await store.write({
      base: latest?.version ?? 0,
      document: {
        ...document,
        policies: { ...policies, packs: { ...packs, [name]: { ...pack, ref } } },
      },
      author: { name: "the command line" },
      comment: `stage pack ${name} now at ${ref} (${commit.slice(0, 12)})`,
    });
    write(`stored as version ${version}; the server restarts to apply it\n`);
  } catch (error) {
    if (error instanceof SettingsError) throw new UsageError(error.message);
    throw error;
  }
}
