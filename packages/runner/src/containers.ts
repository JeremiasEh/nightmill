/**
 * The Docker objects of one run, as pure functions of the run spec, so the
 * hardening can be checked without Docker.
 *
 * A run has three steps, each in its own container with the same isolation:
 *
 * 1. prepare (helper image, no network): clones the input bundle into the
 *    workspace and receives the run's files.
 * 2. agent (run image, run network): does the work.
 * 3. collect (helper image, no network): commits what is left uncommitted and
 *    bundles the branch.
 *
 * The runner itself never runs git on repository content: a repository's own
 * configuration can execute commands.
 */
import { posix } from "node:path";
import type { RunSpec } from "@nightmill/sdk";
import type { EgressAttachment } from "./egress.js";
import { RESULT_REFS } from "./result-refs.js";
import { takeInput } from "./take-input.js";

export const LABEL_MANAGED = "io.nightmill.managed";
/** Whose it is, where several nightmill instances share a Docker host. */
export const LABEL_INSTANCE = "io.nightmill.instance";
export const LABEL_RUN = "io.nightmill.run";
/** Which runner started a run pod: several servers' runners share one namespace. */
export const LABEL_RUNNER = "io.nightmill.runner";

/** Fixed paths inside the helper image (see `images/git-helper`). */
export const HELPER_PATHS = { repo: "/repo", transfer: "/transfer", home: "/home/nightmill" };

export type Step = "prepare" | "agent" | "collect";
/** The containers of an image build; see `image-build.ts`. */
export type BuildStep = "base" | "build" | "image";

export interface ContainerSettings {
  /** OCI runtime for the run's isolation, such as `runsc`. */
  runtime: string;
  helperImage: string;
  uid: number;
  gid: number;
  /** Home directory of the run user inside the agent container. */
  home: string;
  tmpSizeMb: number;
}

export function names(runId: string) {
  const base = `nightmill-${runId}`;
  return {
    network: base,
    volumes: { repo: `${base}-repo`, home: `${base}-home`, transfer: `${base}-transfer` },
    container: (step: Step | BuildStep) => `${base}-${step}`,
    build: `${base}-build`,
  };
}

export function labels(runId: string): Record<string, string> {
  return { [LABEL_MANAGED]: "true", [LABEL_RUN]: runId };
}

export function volumeBody(runId: string, name: string) {
  return { Name: name, Driver: "local", Labels: labels(runId) };
}

/** An internal network: no route out, and nothing on it but the run and, if attached, the proxy. */
export function networkBody(runId: string) {
  return {
    Name: names(runId).network,
    Driver: "bridge",
    Internal: true,
    Attachable: false,
    Labels: labels(runId),
  };
}

const MIB = 1024 * 1024;

function hostConfig(
  spec: RunSpec,
  settings: ContainerSettings,
  networkMode: string,
  mounts: { source: string; target: string; copyFromImage: boolean }[],
) {
  return {
    Runtime: settings.runtime,
    Privileged: false,
    ReadonlyRootfs: true,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
    NanoCpus: Math.round(spec.limits.cpus * 1e9),
    Memory: spec.limits.memoryMb * MIB,
    MemorySwap: spec.limits.memoryMb * MIB,
    PidsLimit: spec.limits.pids,
    Ulimits: [{ Name: "nofile", Soft: 4096, Hard: 4096 }],
    Tmpfs: { "/tmp": `rw,nosuid,nodev,size=${settings.tmpSizeMb}m,mode=1777` },
    Mounts: mounts.map((mount) => ({
      Type: "volume",
      Source: mount.source,
      Target: mount.target,
      VolumeOptions: { NoCopy: !mount.copyFromImage },
    })),
    NetworkMode: networkMode,
    IpcMode: "private",
    PublishAllPorts: false,
    RestartPolicy: { Name: "no" },
    AutoRemove: false,
    LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
  };
}

function base(spec: RunSpec, settings: ContainerSettings) {
  return {
    User: `${settings.uid}:${settings.gid}`,
    Hostname: "sandbox",
    Labels: labels(spec.runId),
    AttachStdin: false,
    OpenStdin: false,
    Tty: false,
  };
}

/** Environment for helpers: nothing from the repository or the run's home is read as git config. */
const HELPER_ENV = ["HOME=/tmp", "GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0"];

const PREPARE_SCRIPT = `set -eu
${takeInput("/repo")}`;

const COLLECT_SCRIPT = `set -eu
cd /repo
G="git -c core.hooksPath=/dev/null -c core.fsmonitor=false"
$G add --all
if ! $G diff --cached --quiet; then
  $G -c user.name=nightmill -c user.email=nightmill@invalid commit --quiet --no-verify -m "Uncommitted changes of run $2"
fi
${RESULT_REFS}
# $refs is split on purpose: one argument each.
$G bundle create --quiet /transfer/result.bundle $refs`;

export function prepareContainer(spec: RunSpec, settings: ContainerSettings) {
  const volumes = names(spec.runId).volumes;
  return {
    ...base(spec, settings),
    Image: settings.helperImage,
    Entrypoint: ["/bin/sh", "-c", PREPARE_SCRIPT, "prepare"],
    Cmd: [spec.workspace.branch],
    Env: HELPER_ENV,
    WorkingDir: "/tmp",
    // The first container to mount a volume sets its owner (from the helper
    // image), so prepare mounts all of them.
    HostConfig: hostConfig(spec, settings, "none", [
      { source: volumes.repo, target: HELPER_PATHS.repo, copyFromImage: true },
      { source: volumes.home, target: HELPER_PATHS.home, copyFromImage: true },
      { source: volumes.transfer, target: HELPER_PATHS.transfer, copyFromImage: true },
    ]),
  };
}

export function agentContainer(
  spec: RunSpec,
  settings: ContainerSettings,
  egress: EgressAttachment,
) {
  const { network, volumes } = names(spec.runId);
  const env = { ...spec.env, ...egress.env, HOME: settings.home };
  const host = hostConfig(spec, settings, network, [
    { source: volumes.repo, target: spec.workspace.path, copyFromImage: false },
    { source: volumes.home, target: settings.home, copyFromImage: false },
  ]);
  return {
    ...base(spec, settings),
    Image: spec.image,
    Entrypoint: [spec.command[0]],
    Cmd: spec.command.slice(1),
    Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
    WorkingDir: spec.workspace.path,
    HostConfig: {
      ...host,
      ExtraHosts: Object.entries(egress.hosts).map(([name, address]) => `${name}:${address}`),
    },
  };
}

export function collectContainer(spec: RunSpec, settings: ContainerSettings) {
  const volumes = names(spec.runId).volumes;
  return {
    ...base(spec, settings),
    Image: settings.helperImage,
    Entrypoint: ["/bin/sh", "-c", COLLECT_SCRIPT, "collect"],
    Cmd: [spec.workspace.branch, spec.runId],
    Env: HELPER_ENV,
    WorkingDir: "/tmp",
    HostConfig: hostConfig(spec, settings, "none", [
      { source: volumes.repo, target: HELPER_PATHS.repo, copyFromImage: false },
      { source: volumes.transfer, target: HELPER_PATHS.transfer, copyFromImage: false },
    ]),
  };
}

/** True if one path is the other or inside it. */
export function overlaps(a: string, b: string): boolean {
  const left = posix.normalize(`${a}/`);
  const right = posix.normalize(`${b}/`);
  return left.startsWith(right) || right.startsWith(left);
}
