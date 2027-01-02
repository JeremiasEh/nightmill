/**
 * Stage packs: git repositories with `stages/<name>.yaml` and
 * `flows/<name>.yaml`, at a tag or commit. nightmill reads a pack once per
 * ref, keeps what it read, and adds its stages and flows to the company's
 * library as `<pack>/<name>`. Which ref counts is a setting, so an update is
 * a change of the settings, audited as any.
 */
import { checkLibraryFlow, checkLibraryStage } from "@nightmill/core";
import type { Logger, RepoRef, ScmHost } from "@nightmill/sdk";
import type pg from "pg";
import { parse } from "yaml";
import type { InstanceConfig } from "./config.js";

const FILE = /^(stages|flows)\/([a-z0-9][a-z0-9-]{0,62})\.ya?ml$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** So that a pack cannot fill the database. */
const MAX_FILES = 200;
const MAX_FILE_BYTES = 100_000;

export interface PackContent {
  stages: Record<string, Record<string, unknown>>;
  flows: Record<string, Record<string, unknown>>;
}

export interface LoadedPack {
  name: string;
  repository: string;
  ref: string;
  /** Once read. */
  commit?: string;
  content?: PackContent;
  /** Why it could not be read, or what in it is wrong. */
  problem?: string;
}

export interface PackChange {
  kind: "stage" | "flow";
  name: string;
  change: "added" | "removed" | "changed";
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** The mirror's part that packs need. */
export interface PackMirror {
  sync(repo: RepoRef, remote: Awaited<ReturnType<ScmHost["remote"]>>): Promise<void>;
  tags(remote: Awaited<ReturnType<ScmHost["remote"]>>): Promise<{ name: string; sha: string }[]>;
  hasCommit(repo: RepoRef, commit: string): Promise<boolean>;
  files(repo: RepoRef, commit: string): Promise<string[]>;
  readFile(repo: RepoRef, commit: string, file: string): Promise<string | undefined>;
}

export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackError";
  }
}

export function repoOf(repository: string): RepoRef {
  const [host, ...path] = repository.split("/") as [string, ...string[]];
  return { host, path: path.join("/") };
}

/**
 * What the files of a pack say, checked as library stages and flows are.
 * Its flows name its own stages as `uses: ./<stage>`: here they become
 * `org://<pack>/<stage>`, whatever the pack is called.
 */
export function readPack(pack: string, files: Record<string, string>): PackContent {
  const content: PackContent = { stages: {}, flows: {} };
  const problems: string[] = [];
  for (const [file, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const match = FILE.exec(file);
    if (match === null) continue;
    const [, folder, name] = match as unknown as [string, "stages" | "flows", string];
    let value: unknown;
    try {
      value = parse(text);
    } catch (error) {
      problems.push(
        `${file}: no YAML: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
      );
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${file}: a stage or flow is a map of its settings`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    if (folder === "stages") {
      for (const { path, message } of checkLibraryStage(entry)) {
        problems.push(`${file}: ${path === "" ? "" : `${path}: `}${message}`);
      }
      content.stages[name] = entry;
    } else {
      const { title, description, ...flow } = entry;
      const stages = withOwnStages(pack, flow.stages);
      for (const { path, message } of checkLibraryFlow({ ...flow, stages })) {
        problems.push(`${file}: ${path === "" ? "" : `${path}: `}${message}`);
      }
      content.flows[name] = {
        ...(typeof title === "string" && { title }),
        ...(typeof description === "string" && { description }),
        ...flow,
        stages,
      };
    }
  }
  for (const flow of Object.values(content.flows)) {
    for (const [name, stage] of Object.entries(flow.stages as Record<string, unknown>)) {
      const uses = (stage as { uses?: unknown } | null)?.uses;
      const own = typeof uses === "string" && uses.startsWith(`org://${pack}/`);
      if (own && content.stages[uses.slice(`org://${pack}/`.length)] === undefined) {
        problems.push(
          `a flow's stage ${name} uses ./${uses.slice(`org://${pack}/`.length)}, which the pack does not have`,
        );
      }
    }
  }
  if (Object.keys(content.stages).length + Object.keys(content.flows).length === 0) {
    problems.push("it has no stages/*.yaml and no flows/*.yaml");
  }
  if (problems.length > 0) throw new PackError(problems.slice(0, 20).join("; "));
  return content;
}

function withOwnStages(pack: string, stages: unknown): unknown {
  if (typeof stages !== "object" || stages === null || Array.isArray(stages)) return stages;
  return Object.fromEntries(
    Object.entries(stages).map(([name, stage]) => {
      const uses = (stage as { uses?: unknown } | null)?.uses;
      return typeof uses === "string" && uses.startsWith("./")
        ? [name, { ...(stage as object), uses: `org://${pack}/${uses.slice(2)}` }]
        : [name, stage];
    }),
  );
}

/** What changes in the library from one reading of a pack to another. */
export function packChanges(before: PackContent | undefined, after: PackContent): PackChange[] {
  const changes: PackChange[] = [];
  for (const kind of ["stage", "flow"] as const) {
    const key = kind === "stage" ? "stages" : "flows";
    const old = before?.[key] ?? {};
    const now = after[key];
    for (const name of [...new Set([...Object.keys(old), ...Object.keys(now)])].sort()) {
      const was = old[name];
      const is = now[name];
      if (was === undefined && is !== undefined)
        changes.push({ kind, name, change: "added", after: is });
      else if (is === undefined && was !== undefined) {
        changes.push({ kind, name, change: "removed", before: was });
      } else if (
        JSON.stringify(was) !== JSON.stringify(is) &&
        was !== undefined &&
        is !== undefined
      ) {
        changes.push({ kind, name, change: "changed", before: was, after: is });
      }
    }
  }
  return changes;
}

/** The company's library with the packs' stages and flows, as `<pack>/<name>`. */
export function withPacks(config: InstanceConfig, packs: readonly LoadedPack[]): InstanceConfig {
  const loaded = packs.filter((pack) => pack.content !== undefined);
  if (loaded.length === 0) return config;
  const stages = { ...config.policies.stages };
  const flows = { ...config.policies.flows };
  for (const { name: pack, content } of loaded) {
    for (const [name, stage] of Object.entries(content?.stages ?? {})) {
      stages[`${pack}/${name}`] = stage as (typeof stages)[string];
    }
    for (const [name, flow] of Object.entries(content?.flows ?? {})) {
      const {
        title,
        description,
        stages: flowStages,
        edges,
      } = flow as {
        title?: string;
        description?: string;
        stages: Record<string, unknown>;
        edges?: unknown[];
      };
      // The pack's ref is its version: one version here, the history is in git.
      flows[`${pack}/${name}`] = {
        ...(title !== undefined && { title }),
        ...(description !== undefined && { description }),
        versions: [{ version: 1, stages: flowStages, ...(edges !== undefined && { edges }) }],
      } as (typeof flows)[string];
    }
  }
  return { ...config, policies: { ...config.policies, stages, flows } };
}

export class StagePacks {
  readonly #pool: pg.Pool;
  readonly #mirror: PackMirror;
  readonly #host: (repository: string, scm: string | undefined) => Promise<ScmHost>;
  readonly #logger: Logger;
  #loaded: LoadedPack[] = [];

  constructor(options: {
    pool: pg.Pool;
    mirror: PackMirror;
    /** The SCM host a repository is read with. */
    host: (repository: string, scm: string | undefined) => Promise<ScmHost>;
    logger: Logger;
  }) {
    this.#pool = options.pool;
    this.#mirror = options.mirror;
    this.#host = options.host;
    this.#logger = options.logger;
  }

  /** The packs as last loaded. */
  list(): LoadedPack[] {
    return this.#loaded;
  }

  /** The config with the packs' stages and flows in the library. */
  apply(config: InstanceConfig): InstanceConfig {
    return withPacks(config, this.#loaded);
  }

  /**
   * Loads the packs the settings name: what was read before, or reads them
   * now. Without `read`, only what was read before, as the command line does.
   */
  async load(config: InstanceConfig, options: { read?: boolean } = {}): Promise<LoadedPack[]> {
    const read = options.read ?? true;
    this.#loaded = await Promise.all(
      Object.entries(config.policies.packs).map(async ([name, { repository, ref, scm }]) => {
        const pack = { name, repository, ref };
        try {
          const kept = await this.#kept(repository, ref);
          if (kept !== undefined) return { ...pack, ...kept };
          if (!read)
            return { ...pack, problem: "not read yet: the server reads it when it starts" };
          return { ...pack, ...(await this.read(name, repository, ref, scm)) };
        } catch (error) {
          const problem = error instanceof Error ? error.message : String(error);
          this.#logger.warn("cannot read a stage pack", { pack: name, repository, ref, problem });
          return { ...pack, problem };
        }
      }),
    );
    return this.#loaded;
  }

  async #kept(repository: string, ref: string) {
    const { rows } = await this.#pool.query<{ commit: string; content: PackContent }>(
      "select commit, content from stage_packs where repository = $1 and ref = $2",
      [repository, ref],
    );
    return rows[0];
  }

  /** Reads a pack at a ref from git, and keeps it; throws why it cannot. */
  async read(
    name: string,
    repository: string,
    ref: string,
    scm: string | undefined,
  ): Promise<{ commit: string; content: PackContent }> {
    const kept = await this.#kept(repository, ref);
    if (kept !== undefined) return kept;
    const repo = repoOf(repository);
    const host = await this.#host(repository, scm);
    const remote = await host.remote(repo);
    await this.#mirror.sync(repo, remote);
    let commit = ref;
    if (!SHA.test(ref)) {
      const tag = (await this.#mirror.tags(remote)).find((each) => each.name === ref);
      if (tag === undefined) throw new PackError(`${repository} has no tag ${ref}`);
      commit = tag.sha;
    }
    if (!(await this.#mirror.hasCommit(repo, commit))) {
      throw new PackError(`${ref} is on no branch of ${repository}: nightmill reads only those`);
    }
    const names = (await this.#mirror.files(repo, commit)).filter((file) => FILE.test(file));
    if (names.length > MAX_FILES) throw new PackError(`more than ${MAX_FILES} stages and flows`);
    const files: Record<string, string> = {};
    for (const file of names) {
      const text = (await this.#mirror.readFile(repo, commit, file)) ?? "";
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
        throw new PackError(`${file} is larger than ${MAX_FILE_BYTES / 1000} kB`);
      }
      files[file] = text;
    }
    const content = readPack(name, files);
    await this.#pool.query(
      `insert into stage_packs (repository, ref, commit, content) values ($1, $2, $3, $4)
       on conflict (repository, ref) do nothing`,
      [repository, ref, commit, content],
    );
    return { commit, content };
  }

  /** The tags of a pack's repository, to choose the next version. */
  async tags(
    repository: string,
    scm: string | undefined,
  ): Promise<{ name: string; commit: string }[]> {
    const host = await this.#host(repository, scm);
    const tags = await this.#mirror.tags(await host.remote(repoOf(repository)));
    return tags
      .map(({ name, sha }) => ({ name, commit: sha }))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
  }
}
