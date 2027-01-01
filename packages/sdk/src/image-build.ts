/**
 * Building the sandbox image a project defines with a Dockerfile. The
 * Dockerfile's commands are as untrusted as a run, so the build is isolated
 * like one, and its result is never trusted more than any other image.
 */
import { checkRunSpec, isEgressHost, type RunSpecProblem } from "./run-spec.js";
import type { Isolation, RegistryLogin, RunAbout, RunHandle, RunLimits } from "./runner.js";

export interface ImageBuildSpec {
  /** Names the build like a run id names a run; the two must differ. */
  buildId: string;
  /** Whose image it is. A new image replaces the project's earlier ones with the same base. */
  project: string;
  /** The agent's image, pinned by digest: what `FROM ${NIGHTMILL_AGENT}` means. */
  base: string;
  /** Location of a tar archive with the build context. */
  context: string;
  /** Changes whenever the context does, such as its git tree id. */
  contextId: string;
  /** Path of the Dockerfile in the context. */
  dockerfile: string;
  /** Hostnames the build may reach through the egress proxy. */
  egress: string[];
  /** For the policies of the egress proxy. */
  about: RunAbout;
  isolation: Isolation;
  limits: RunLimits;
  /** The login to pull `base` with, where its registry needs one. */
  registryLogin?: RegistryLogin | undefined;
}

export interface ImageBuilder {
  /**
   * Builds the image, or finds the one built earlier from the same input. The
   * `end` event carries the image's id if there is one. Implementations must
   * reject a spec that fails `checkImageBuildSpec`, with a `RunRejectedError`.
   */
  buildImage(spec: ImageBuildSpec): Promise<RunHandle>;
}

const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Problems with a build spec; empty when the build may start. */
export function checkImageBuildSpec(spec: ImageBuildSpec): RunSpecProblem[] {
  // Where a build and a run have the same fields, the same rules apply.
  const problems = checkRunSpec({
    runId: spec.buildId,
    image: spec.base,
    command: ["build"],
    env: {},
    files: [],
    workspace: { bundle: spec.context, branch: "main", path: "/work" },
    egress: spec.egress.filter(isEgressHost),
    models: [],
    mcp: [],
    about: spec.about,
    isolation: spec.isolation,
    limits: spec.limits,
    registryLogin: spec.registryLogin,
  }).map(({ field, message }) => ({
    field: { runId: "buildId", image: "base" }[field] ?? field,
    message,
  }));
  const problem = (field: string, message: string) => problems.push({ field, message });
  spec.egress.forEach((host, index) => {
    if (!isEgressHost(host)) problem(`egress[${index}]`, "use a hostname or `*.` and a hostname");
  });
  if (!PROJECT.test(spec.project)) problem("project", "use letters, digits, `_`, `.` and `-`");
  if (!/^[0-9a-f]{40,64}$/.test(spec.contextId)) problem("contextId", "must be a hex digest");
  if (
    !/^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(spec.dockerfile) ||
    spec.dockerfile.split("/").includes("..")
  ) {
    problem("dockerfile", "must be a relative path without `..`");
  }
  return problems;
}
