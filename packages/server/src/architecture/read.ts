import { Worker } from "node:worker_threads";
import { type ArchitectureRule, ruleBreaches } from "@nightmill/core";
import type { GitMirror } from "@nightmill/git";
import type { RepoRef } from "@nightmill/sdk";
import {
  type ArchitectureDelta,
  type ArchitectureModel,
  diffArchitecture,
  EMPTY_MODEL,
  isLayoutFile,
  isModelFile,
  relationIds,
} from "./model.js";
import type { RawModel } from "./worker.js";

/** Beyond these, a model is not read: it is no architecture a human looks at. */
export const LIMITS = { files: 200, bytes: 1024 * 1024, ms: 30_000, memoryMb: 512 };

// Built, the worker is JavaScript; under the tests, Node runs its source.
const WORKER = new URL(
  import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js",
  import.meta.url,
);

const failed = (reason: string): ArchitectureModel => ({ ...EMPTY_MODEL, errors: [reason] });

/** Reads a LikeC4 model from its files, by path; never throws, but says what went wrong. */
export async function readModel(
  sources: Record<string, string>,
  limits = LIMITS,
): Promise<ArchitectureModel> {
  const files = Object.entries(sources).filter(([path]) => isModelFile(path) || isLayoutFile(path));
  if (!files.some(([path]) => isModelFile(path))) return EMPTY_MODEL;
  if (files.length > limits.files) {
    return failed(`the model has ${files.length} files, more than the ${limits.files} read`);
  }
  const bytes = files.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0);
  if (bytes > limits.bytes) {
    return failed(`the model has ${bytes} bytes, more than the ${limits.bytes} read`);
  }
  const raw = await new Promise<{ model?: RawModel; error?: string }>((resolve) => {
    const worker = new Worker(WORKER, {
      workerData: Object.fromEntries(files),
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
      stdout: true,
      stderr: true,
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve({ error: `reading the model took longer than ${limits.ms / 1000} seconds` });
    }, limits.ms);
    const done = (result: { model?: RawModel; error?: string }) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    worker.once("message", done);
    worker.once("error", (error) => done({ error: error.message }));
    worker.once("exit", (code) => done({ error: `reading the model stopped (${code})` }));
  });
  if (raw.model === undefined) return failed(`the model could not be read: ${raw.error}`);
  return fromRaw(raw.model);
}

/** Gives relations ids of their own, which stay as long as they join the same elements. */
function fromRaw({ elements, relations, views, errors }: RawModel): ArchitectureModel {
  const named = relationIds(relations);
  const idOf = new Map(named.map(({ ref, id }) => [ref, id]));
  return {
    elements,
    relations: named.map(({ ref: _, ...relation }) => relation),
    views: views.map(({ nodes, edges, ...view }) => ({
      ...view,
      nodes: nodes.map(({ id: _, ...node }) => node),
      edges: edges.map((edge) => ({
        ...edge,
        relations: edge.relations.flatMap((ref) => idOf.get(ref) ?? []),
      })),
    })),
    errors,
  };
}

/** The model files of a commit, and the layouts arranged by hand, by path. */
async function sourcesAt(mirror: GitMirror, repo: RepoRef, commit: string) {
  const paths = (await mirror.files(repo, commit)).filter(
    (path) => isModelFile(path) || isLayoutFile(path),
  );
  if (paths.length > LIMITS.files) return Object.fromEntries(paths.map((path) => [path, ""]));
  const texts = await Promise.all(paths.map((path) => mirror.readFile(repo, commit, path)));
  return Object.fromEntries(paths.map((path, index) => [path, texts[index] ?? ""]));
}

/** What the model after the change breaks of the rules, and whether it did before. */
function breachesOf(
  rules: readonly ArchitectureRule[],
  before: ArchitectureModel,
  after: ArchitectureModel,
): Pick<ArchitectureDelta, "breaches"> {
  if (rules.length === 0) return {};
  const old = new Set(
    ruleBreaches(rules, before).map(({ rule, relation }) => `${rule}\n${relation}`),
  );
  return {
    breaches: ruleBreaches(rules, after).map((breach) => ({
      ...breach,
      before: old.has(`${breach.rule}\n${breach.relation}`),
    })),
  };
}

const cache = new Map<string, Promise<ArchitectureDelta>>();
const CACHED = 32;

/**
 * What a change does to the project's architecture model, if it changes any
 * of its files; null if it does not. Kept for the last few changes asked for.
 */
export function architectureDelta(
  mirror: GitMirror,
  repo: RepoRef,
  base: string,
  sha: string,
  changed: readonly string[],
  rules: readonly ArchitectureRule[] = [],
): Promise<ArchitectureDelta> | null {
  if (!changed.some(isModelFile)) return null;
  const key = `${repo.host}/${repo.path}:${base}..${sha}:${JSON.stringify(rules)}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const delta = (async (): Promise<ArchitectureDelta> => {
    // One after the other, so that only one worker takes memory.
    const before = await readModel(await sourcesAt(mirror, repo, base));
    const after = await readModel(await sourcesAt(mirror, repo, sha));
    const breaches = breachesOf(rules, before, after);
    if (before.elements.length === 0 && before.errors.length > 0) {
      // Compared with nothing, all would look new.
      const errors = before.errors.map((error) => `before the change: ${error}`);
      return {
        elements: [],
        relations: [],
        views: [],
        errors: [...errors, ...after.errors],
        ...breaches,
      };
    }
    return { ...diffArchitecture(before, after), ...breaches };
  })();
  cache.set(key, delta);
  delta.catch(() => cache.delete(key));
  if (cache.size > CACHED) cache.delete(cache.keys().next().value ?? key);
  return delta;
}
