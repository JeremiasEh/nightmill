import { posix } from "node:path";
import { checkRunSpec, type Isolation, type RunSpec } from "@nightmill/sdk";
import { overlaps } from "./containers.js";
import { packTar, type TarEntry } from "./docker/tar.js";
import { isReservedEnv } from "./egress.js";

export interface RunCheckContext {
  allowInsecure: boolean;
  /** The isolations this runner offers. */
  isolations: readonly Isolation[];
  /** Home directory of the run user. */
  home: string;
  /** False when the runner has no way out for runs. */
  egress: boolean;
  /** True if a run with this id is already running. */
  active: boolean;
}

/** What keeps a spec from running on a runner, whichever its kind; empty when it may run. */
export function runProblems(spec: RunSpec, context: RunCheckContext): string[] {
  const problems = checkRunSpec(spec, { allowInsecure: context.allowInsecure }).map(
    (problem) => `${problem.field}: ${problem.message}`,
  );
  if (!context.isolations.includes(spec.isolation)) {
    problems.push(`isolation: \`${spec.isolation}\` is not offered by this runner`);
  }
  for (const name of Object.keys(spec.env)) {
    if (isReservedEnv(name)) problems.push(`env.${name}: set by the runner`);
  }
  if (!context.egress) {
    for (const field of ["egress", "models", "mcp"] as const) {
      if (spec[field].length > 0) {
        problems.push(`${field}: this runner has no egress proxy configured`);
      }
    }
  }
  if (posix.normalize(spec.workspace.path) === "/") {
    problems.push("workspace.path: must not be `/`");
  }
  if (overlaps(spec.workspace.path, context.home)) {
    problems.push(`workspace.path: must not overlap the home directory ${context.home}`);
  }
  spec.files.forEach((file, index) => {
    const path = posix.normalize(file.path);
    if (!path.startsWith(`${context.home}/`)) {
      problems.push(`files[${index}].path: must be inside ${context.home}`);
    }
  });
  if (context.active) problems.push(`runId: run ${spec.runId} is already running`);
  return problems;
}

/** The run's files, as an archive relative to the home directory, with the parent directories. */
export function homeArchive(
  spec: RunSpec,
  home: string,
  owner: Pick<TarEntry, "uid" | "gid">,
): Buffer {
  const directories = new Set<string>();
  const files: TarEntry[] = [];
  for (const file of spec.files) {
    const relative = posix.relative(home, posix.normalize(file.path));
    const parts = relative.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      directories.add(`${parts.slice(0, depth).join("/")}/`);
    }
    files.push({ name: relative, content: Buffer.from(file.content), mode: 0o600, ...owner });
  }
  const directoryEntries = [...directories]
    .sort()
    .map((name): TarEntry => ({ name, mode: 0o700, ...owner }));
  return packTar([...directoryEntries, ...files]);
}
