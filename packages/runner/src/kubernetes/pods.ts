/**
 * The pod of one run, as a pure function of the run spec, so the hardening
 * can be checked without a cluster.
 *
 * A run is one pod with the same isolation (RuntimeClass) for all its parts:
 *
 * 1. prepare (init container, helper image): waits for the input, which the
 *    runner sends through `exec`, then clones it into the workspace.
 * 2. agent (run image): does the work.
 * 3. collect (helper image): idles beside the agent. When the agent has
 *    ended, the runner runs the collect script in it and reads the bundle
 *    from its stdout. On a time limit, the runner ends the agent's processes
 *    from here first: the pod shares one process namespace.
 *
 * The agent can see collect's processes and files (`/proc/<pid>/root`), but
 * collect mounts only the workspace, which the agent has anyway, and holds no
 * secret: like the collect container in Docker, which runs git on the
 * agent's repository, its output is the agent's to shape.
 */
import { createHash } from "node:crypto";
import type { RunSpec } from "@nightmill/sdk";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_RUN, LABEL_RUNNER } from "../containers.js";
import { type EgressAttachment, wantsEgress } from "../egress.js";
import { RESULT_REFS } from "../result-refs.js";
import { takeInput } from "../take-input.js";

/** What another runner needs to follow a run pod whose own runner is gone. */
export const ANNOTATION_BRANCH = "io.nightmill.branch";
export const ANNOTATION_TIMEOUT = "io.nightmill.timeout-seconds";
export const ANNOTATION_EGRESS = "io.nightmill.egress";
/** What the run may reach through the egress proxy, for a runner that follows it to register it again. */
export const ANNOTATION_EGRESS_REQUEST = "io.nightmill.egress-request";
/** Larger, the request is left out: Kubernetes takes 256 KiB of annotations in all. */
const MAX_EGRESS_REQUEST = 64 * 1024;

/** The run's egress request, as `ANNOTATION_EGRESS_REQUEST` keeps it; undefined if too large. */
export function egressRequestNote(spec: RunSpec): string | undefined {
  const note = JSON.stringify({
    hosts: spec.egress,
    models: spec.models,
    mcp: spec.mcp,
    ...(spec.registries?.length && { registries: spec.registries }),
    ...(spec.allowedModels && { allowedModels: spec.allowedModels }),
    about: spec.about,
  });
  return note.length > MAX_EGRESS_REQUEST ? undefined : note;
}

/**
 * Paths in the helper containers. The workspace and the home directory are
 * directories that prepare creates in one volume, so that they belong to the
 * run user (a volume itself belongs to root), mounted by the others with
 * `subPath`.
 */
export const POD_PATHS = {
  data: "/data",
  repo: "/data/repo",
  home: "/data/home",
  transfer: "/transfer",
  /** Where collect has the workspace. */
  collect: "/repo",
};
/** Created last when the input is in place. */
export const READY_FILE = ".ready";

export interface PodSettings {
  instance: string;
  /** The runner that starts the pod, as a label value. */
  runner: string;
  runtimeClass: string;
  helperImage: string;
  imagePullSecrets: readonly string[];
  nodeSelector: Record<string, string>;
  uid: number;
  gid: number;
  home: string;
  tmpSizeMb: number;
  workspaceSizeMb: number;
  homeSizeMb: number;
  helperCpus: number;
  helperMemoryMb: number;
  /** How long prepare waits for its input. */
  startTimeoutSeconds: number;
  helperTimeoutSeconds: number;
}

/** A pod name that Kubernetes accepts for any run id, and differs between instances. */
/** The Secret with a run's registry login: its pod's name and `-pull`. */
export const pullSecretName = (pod: string) => `${pod}-pull`;

export function podName(instance: string, runId: string): string {
  const hash = createHash("sha256").update(`${instance}/${runId}`).digest("hex").slice(0, 20);
  return `${instance}-run-${hash}`;
}

/** Environment for helpers: nothing from the repository or the run's home is read as git config. */
const HELPER_ENV = [
  { name: "HOME", value: "/nonexistent" },
  { name: "GIT_CONFIG_NOSYSTEM", value: "1" },
  { name: "GIT_CONFIG_GLOBAL", value: "/dev/null" },
  { name: "GIT_TERMINAL_PROMPT", value: "0" },
];

function prepareScript(waitSeconds: number): string {
  return `set -eu
i=0
until [ -e /transfer/${READY_FILE} ]; do
  i=$((i + 1))
  if [ "$i" -gt ${waitSeconds * 5} ]; then echo "the input did not arrive" >&2; exit 1; fi
  sleep 0.2
done
mkdir -p -m 700 /data/home
${takeInput("/data/repo")}`;
}

/** Run in collect: everything but the bundle goes to stderr. */
export const COLLECT_SCRIPT = `set -eu
cd /repo
G="git -c core.hooksPath=/dev/null -c core.fsmonitor=false"
$G add --all >&2
if ! $G diff --cached --quiet; then
  $G -c user.name=nightmill -c user.email=nightmill@invalid commit --quiet --no-verify -m "Uncommitted changes of run $2" >&2
fi
${RESULT_REFS}
# $refs is split on purpose: one argument each.
$G bundle create --quiet - $refs`;

/**
 * Run in collect on a time limit: ends every process of the pod but its own
 * (by mount namespace) and the pod's first process. Repeated, for processes
 * that fork meanwhile.
 */
export const STOP_SCRIPT = `me=$(readlink /proc/self/ns/mnt)
for round in 1 2 3; do
  for p in /proc/[0-9]*; do
    pid=\${p#/proc/}
    [ "$pid" = 1 ] && continue
    ns=$(readlink "$p/ns/mnt" 2>/dev/null) || continue
    [ "$ns" = "$me" ] && continue
    kill -KILL "$pid" 2>/dev/null || true
  done
  sleep 0.2
done`;

function securityContext(settings: PodSettings) {
  return {
    runAsUser: settings.uid,
    runAsGroup: settings.gid,
    runAsNonRoot: true,
    privileged: false,
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
    seccompProfile: { type: "RuntimeDefault" },
  };
}

function helperResources(settings: PodSettings) {
  return {
    requests: { cpu: "100m", memory: `${Math.min(256, settings.helperMemoryMb)}Mi` },
    limits: { cpu: String(settings.helperCpus), memory: `${settings.helperMemoryMb}Mi` },
  };
}

export function runPod(spec: RunSpec, settings: PodSettings, egress: EgressAttachment) {
  const env = { ...spec.env, ...egress.env, HOME: settings.home };
  // The run's own login, made beside the pod, once the pod is there to own it.
  const pullSecrets = [
    ...settings.imagePullSecrets,
    ...(spec.registryLogin === undefined
      ? []
      : [pullSecretName(podName(settings.instance, spec.runId))]),
  ];
  const cpu = String(spec.limits.cpus);
  const memory = `${spec.limits.memoryMb}Mi`;
  // A backstop if the runner is gone: it deletes the pod itself otherwise.
  const deadline =
    settings.startTimeoutSeconds + 2 * settings.helperTimeoutSeconds + spec.limits.timeoutSeconds;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName(settings.instance, spec.runId),
      labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: settings.instance,
        [LABEL_RUNNER]: settings.runner,
      },
      annotations: {
        [LABEL_RUN]: spec.runId,
        [ANNOTATION_BRANCH]: spec.workspace.branch,
        [ANNOTATION_TIMEOUT]: String(spec.limits.timeoutSeconds),
        [ANNOTATION_EGRESS]: String(wantsEgress(spec)),
        ...(wantsEgress(spec) && egressRequestNote(spec) !== undefined
          ? { [ANNOTATION_EGRESS_REQUEST]: egressRequestNote(spec) as string }
          : {}),
      },
    },
    spec: {
      runtimeClassName: settings.runtimeClass,
      restartPolicy: "Never",
      activeDeadlineSeconds: deadline + 300,
      terminationGracePeriodSeconds: 1,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      shareProcessNamespace: true,
      hostname: "sandbox",
      // No name service: the one name a run needs is in hostAliases.
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      hostAliases: Object.entries(egress.hosts).map(([hostname, ip]) => ({
        ip,
        hostnames: [hostname],
      })),
      securityContext: {
        runAsUser: settings.uid,
        runAsGroup: settings.gid,
        runAsNonRoot: true,
        fsGroup: settings.gid,
        seccompProfile: { type: "RuntimeDefault" },
      },
      ...(Object.keys(settings.nodeSelector).length > 0
        ? { nodeSelector: settings.nodeSelector }
        : {}),
      ...(pullSecrets.length > 0
        ? { imagePullSecrets: pullSecrets.map((name) => ({ name })) }
        : {}),
      initContainers: [
        {
          name: "prepare",
          image: settings.helperImage,
          imagePullPolicy: "IfNotPresent",
          command: [
            "/bin/sh",
            "-c",
            prepareScript(settings.startTimeoutSeconds),
            "prepare",
            spec.workspace.branch,
          ],
          env: HELPER_ENV,
          workingDir: "/tmp",
          resources: helperResources(settings),
          securityContext: securityContext(settings),
          volumeMounts: [
            { name: "data", mountPath: POD_PATHS.data },
            { name: "transfer", mountPath: POD_PATHS.transfer },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ],
      containers: [
        {
          name: "agent",
          image: spec.image,
          imagePullPolicy: "IfNotPresent",
          command: [...spec.command],
          env: Object.entries(env).map(([name, value]) => ({ name, value })),
          workingDir: spec.workspace.path,
          resources: { requests: { cpu, memory }, limits: { cpu, memory } },
          securityContext: securityContext(settings),
          volumeMounts: [
            { name: "data", mountPath: spec.workspace.path, subPath: "repo" },
            { name: "data", mountPath: settings.home, subPath: "home" },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
        {
          name: "collect",
          image: settings.helperImage,
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", "exec sleep infinity"],
          env: HELPER_ENV,
          workingDir: "/",
          resources: helperResources(settings),
          securityContext: securityContext(settings),
          volumeMounts: [{ name: "data", mountPath: POD_PATHS.collect, subPath: "repo" }],
        },
      ],
      volumes: [
        {
          name: "data",
          emptyDir: { sizeLimit: `${settings.workspaceSizeMb + settings.homeSizeMb}Mi` },
        },
        { name: "transfer", emptyDir: { sizeLimit: `${settings.workspaceSizeMb}Mi` } },
        { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: `${settings.tmpSizeMb}Mi` } },
      ],
    },
  };
}

/**
 * A pod like a run's that tries to reach the Kubernetes API, which no run may:
 * it exits with 3 if it cannot, and 0 if network policies are not enforced.
 */
export function networkCheckPod(name: string, settings: PodSettings) {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: settings.instance,
        [LABEL_RUNNER]: settings.runner,
      },
    },
    spec: {
      runtimeClassName: settings.runtimeClass,
      restartPolicy: "Never",
      activeDeadlineSeconds: settings.startTimeoutSeconds + 60,
      terminationGracePeriodSeconds: 1,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: {
        runAsUser: settings.uid,
        runAsGroup: settings.gid,
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      },
      ...(Object.keys(settings.nodeSelector).length > 0
        ? { nodeSelector: settings.nodeSelector }
        : {}),
      ...(settings.imagePullSecrets.length > 0
        ? { imagePullSecrets: settings.imagePullSecrets.map((secret) => ({ name: secret })) }
        : {}),
      containers: [
        {
          name: "check",
          image: settings.helperImage,
          imagePullPolicy: "IfNotPresent",
          command: [
            "/bin/bash",
            "-c",
            'if timeout 5 bash -c "</dev/tcp/$KUBERNETES_SERVICE_HOST/$KUBERNETES_SERVICE_PORT"; then exit 0; fi; exit 3',
          ],
          resources: helperResources(settings),
          securityContext: securityContext(settings),
        },
      ],
    },
  };
}
