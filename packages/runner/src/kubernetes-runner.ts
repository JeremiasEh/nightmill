import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Isolation,
  type Logger,
  type ModelAccess,
  type ModelUsage,
  type RunEndReason,
  type RunHandle,
  type Runner,
  type RunnerEvent,
  RunRejectedError,
  type RunSpec,
} from "@nightmill/sdk";
import type { BundleStore } from "./bundle-store.js";
import { Channel } from "./channel.js";
import { homeArchive, runProblems } from "./checks.js";
import { LABEL_INSTANCE, LABEL_RUN, LABEL_RUNNER } from "./containers.js";
import { LineSplitter, type OutputStream } from "./docker/stream.js";
import { packTar } from "./docker/tar.js";
import { type EgressRequest, wantsEgress } from "./egress.js";
import type { ContainerState, KubernetesClient, Pod } from "./kubernetes/client.js";
import { closedPodEgress, type PodEgress } from "./kubernetes/egress.js";
import {
  ANNOTATION_BRANCH,
  ANNOTATION_EGRESS,
  ANNOTATION_EGRESS_REQUEST,
  ANNOTATION_TIMEOUT,
  COLLECT_SCRIPT,
  networkCheckPod,
  POD_PATHS,
  type PodSettings,
  podName,
  pullSecretName,
  READY_FILE,
  runPod,
  STOP_SCRIPT,
} from "./kubernetes/pods.js";
import { KubernetesRunnerSettings, type KubernetesRunnerSettingsInput } from "./options.js";
import { dockerConfigJson, RegistryLogins } from "./registry-logins.js";

export interface KubernetesRunnerDependencies {
  client: KubernetesClient;
  bundles: BundleStore;
  egress?: PodEgress;
  logger?: Logger;
  /** How often the pod's state is read. */
  pollMs?: number;
  /** Tells this runner's pods from other runners' in the namespace; by default the host's name. */
  runnerId?: string;
  /** Opens the logins of private image registries; without it, the runner takes none. */
  logins?: RegistryLogins;
}

/** The host's name as a label value: its pod's name in Kubernetes. */
export function runnerLabel(name: string): string {
  const value = name
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .slice(0, 63)
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return value === "" ? "runner" : value;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Waiting reasons from which a container does not start by itself. */
const STUCK = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
]);
/** How long the agent may take to end after its processes were killed. */
const STOP_GRACE_MS = 30_000;

type Stop = "timeout" | "cancelled";
type End = Extract<RunnerEvent, { type: "end" }>;

class ActiveRun {
  readonly events = new Channel<RunnerEvent>();
  readonly cancelled = new AbortController();
  stop: Stop | undefined;
}

/** What following a run pod needs of its spec: also what its annotations say. */
interface Job {
  runId: string;
  branch: string;
  /** From when the agent runs; undefined if it has ended already. */
  timeoutMs: number | undefined;
  /** Output only from then on, as when another runner followed it until then. */
  since?: string;
}

/** A run that cannot go on, with the reason it ended. */
class RunEnded extends Error {
  constructor(readonly end: End) {
    super(end.message ?? end.reason);
  }
}

/**
 * Runs each run as a pod in its own namespace, with a RuntimeClass such as
 * gVisor for isolation. See `kubernetes/pods.ts` for the parts of a run.
 * Builds no images: runs use images from a registry.
 */
export class KubernetesRunner implements Runner {
  readonly isolations: readonly Isolation[];
  readonly #settings: KubernetesRunnerSettings;
  readonly #client: KubernetesClient;
  readonly #bundles: BundleStore;
  readonly #egress: PodEgress;
  readonly #logger: Logger;
  readonly #pollMs: number;
  readonly #active = new Map<string, ActiveRun>();
  readonly #runnerId: string;
  readonly #logins: RegistryLogins;

  constructor(settings: KubernetesRunnerSettingsInput, dependencies: KubernetesRunnerDependencies) {
    this.#settings = KubernetesRunnerSettings.parse(settings);
    this.#client = dependencies.client;
    this.#bundles = dependencies.bundles;
    this.#egress = dependencies.egress ?? closedPodEgress;
    this.#logger = dependencies.logger ?? silent;
    this.#pollMs = dependencies.pollMs ?? 1000;
    this.#runnerId = runnerLabel(dependencies.runnerId ?? hostname());
    this.#logins = dependencies.logins ?? new RegistryLogins();
    this.isolations = Object.keys(this.#settings.runtimeClasses) as Isolation[];
  }

  get modelAccess(): ModelAccess | undefined {
    return this.#egress.modelAccess;
  }

  get sealingKey(): string | undefined {
    return this.#logins.publicKey;
  }

  get #namespace(): string {
    return this.#settings.namespace;
  }

  /**
   * Fails if the runner may not manage pods in its namespace, or, unless
   * turned off, if no network policy there denies all traffic of every pod,
   * or if a pod there still reaches the Kubernetes API: the cluster's network
   * plugin does not enforce the policies.
   */
  async verify(): Promise<void> {
    await this.#client.listPods(this.#namespace, `${LABEL_INSTANCE}=${this.#settings.instance}`);
    if (!this.#settings.requireNetworkPolicy) return;
    const policies = await this.#client.listNetworkPolicies(this.#namespace);
    const denies = policies.some((policy) => {
      const selector = policy.spec?.podSelector ?? {};
      const all =
        Object.keys(selector.matchLabels ?? {}).length === 0 &&
        (selector.matchExpressions ?? []).length === 0;
      const types = policy.spec?.policyTypes ?? [];
      return (
        all &&
        types.includes("Ingress") &&
        types.includes("Egress") &&
        (policy.spec?.ingress ?? []).length === 0 &&
        (policy.spec?.egress ?? []).length === 0
      );
    });
    if (!denies) {
      throw new Error(
        `no network policy in namespace ${this.#namespace} denies all traffic of every pod: ` +
          "runs could reach the cluster (the Helm chart creates one; the cluster's network plugin must enforce it)",
      );
    }
    await this.#checkNetwork();
  }

  async #checkNetwork(): Promise<void> {
    const name = `${this.#settings.instance}-network-check-${randomBytes(3).toString("hex")}`;
    const isolation = this.isolations[0] as "gvisor";
    const settings = {
      ...this.#podSettings,
      runtimeClass: this.#settings.runtimeClasses[isolation] as string,
    };
    await this.#client.createPod(this.#namespace, networkCheckPod(name, settings));
    try {
      const deadline = Date.now() + this.#settings.startTimeoutSeconds * 1000;
      for (;;) {
        const pod = await this.#client.getPod(this.#namespace, name);
        const state = pod === undefined ? undefined : stateOf(pod, "check");
        const exitCode = state?.terminated?.exitCode;
        if (exitCode === 3) return;
        if (exitCode === 0) {
          throw new Error(
            `a pod in namespace ${this.#namespace} reached the Kubernetes API: ` +
              "the cluster's network plugin does not enforce network policies, so runs could reach the cluster",
          );
        }
        const waiting = state?.waiting?.reason;
        if (exitCode !== undefined || (waiting !== undefined && STUCK.has(waiting))) {
          throw new Error(
            `the network check in namespace ${this.#namespace} failed: ${waiting ?? `exit code ${exitCode}`}`,
          );
        }
        if (Date.now() > deadline) {
          throw new Error(`the network check in namespace ${this.#namespace} did not end in time`);
        }
        await sleep(this.#pollMs);
      }
    } finally {
      await this.#client.deletePod(this.#namespace, name);
    }
  }

  /** Problems that keep a spec from running here; empty when it may run. */
  check(spec: RunSpec): string[] {
    const problems = runProblems(spec, {
      allowInsecure: false,
      isolations: this.isolations,
      home: this.#settings.home,
      egress: this.#egress !== closedPodEgress,
      active: this.#active.has(spec.runId),
    });
    if (!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(spec.image)) {
      problems.push(
        "image: in Kubernetes, an image from a registry, pinned by digest (name@sha256:…)",
      );
    }
    return problems;
  }

  async start(spec: RunSpec): Promise<RunHandle> {
    const problems = this.check(spec);
    if (problems.length > 0) throw new RunRejectedError(problems);
    const run = new ActiveRun();
    this.#active.set(spec.runId, run);
    void this.#execute(spec, run).finally(() => this.#active.delete(spec.runId));
    return {
      runId: spec.runId,
      events: () => run.events.read(),
      cancel: async () => {
        run.stop ??= "cancelled";
        run.cancelled.abort(new Error("cancelled"));
      },
    };
  }

  /**
   * Deletes run pods of this instance that are not active in this process,
   * such as those of runs interrupted by a restart, and closes their egress.
   * Pods of other runners, such as other servers' in the namespace, only once
   * they ended; `removeStale` takes those whose runs are over.
   */
  removeOrphans(): Promise<number> {
    return this.#remove(() => false);
  }

  /**
   * As `removeOrphans`, and the pods of other runners whose runs are not in
   * `running`, the control plane's runs that go on: such as those of a server
   * that is gone. A pod of the last minutes stays, as `running` may be older.
   */
  removeStale(running: ReadonlySet<string>, minAgeMs = 2 * 60_000): Promise<number> {
    return this.#remove((runId, pod) => {
      const created = Date.parse(pod.metadata.creationTimestamp ?? "");
      return !running.has(runId) && Number.isFinite(created) && Date.now() - created >= minAgeMs;
    });
  }

  async #remove(stale: (runId: string, pod: Pod) => boolean): Promise<number> {
    let removed = 0;
    const pods = await this.#client.listPods(
      this.#namespace,
      `${LABEL_INSTANCE}=${this.#settings.instance}`,
    );
    for (const pod of pods) {
      const runId = pod.metadata.annotations?.[LABEL_RUN];
      if (runId !== undefined && this.#active.has(runId)) continue;
      const mine = pod.metadata.labels?.[LABEL_RUNNER] === this.#runnerId;
      const ended = pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";
      if (!mine && !ended && !(runId !== undefined && stale(runId, pod))) continue;
      if (runId !== undefined) {
        await this.#egress.close(runId).catch((error: unknown) => {
          this.#logger.warn("cannot close the egress of an old run", {
            runId,
            error: String(error),
          });
        });
      }
      await this.#client.deletePod(this.#namespace, pod.metadata.name);
      removed++;
    }
    return removed;
  }

  get #podSettings(): PodSettings {
    const s = this.#settings;
    return {
      instance: s.instance,
      runner: this.#runnerId,
      runtimeClass: "",
      helperImage: s.helperImage,
      imagePullSecrets: s.imagePullSecrets,
      nodeSelector: s.nodeSelector,
      uid: s.uid,
      gid: s.gid,
      home: s.home,
      tmpSizeMb: s.tmpSizeMb,
      workspaceSizeMb: s.workspaceSizeMb,
      homeSizeMb: s.homeSizeMb,
      helperCpus: s.helperCpus,
      helperMemoryMb: s.helperMemoryMb,
      startTimeoutSeconds: s.startTimeoutSeconds,
      helperTimeoutSeconds: s.helperTimeoutSeconds,
    };
  }

  async #execute(spec: RunSpec, run: ActiveRun): Promise<void> {
    const name = podName(this.#settings.instance, spec.runId);
    const egress = wantsEgress(spec);
    let ended = false;
    // Output may still come in while a cancelled run's pod goes away.
    const emit = (stream: OutputStream, line: string) => {
      if (!ended) run.events.push({ type: "output", stream, line });
    };
    let created = false;
    let end: End;
    try {
      const attachment = egress ? await this.#egress.attachment() : { env: {}, hosts: {} };
      const settings = {
        ...this.#podSettings,
        runtimeClass: this.#settings.runtimeClasses[spec.isolation as "gvisor"] as string,
      };
      // Opened before anything is made: a login that does not open ends the run here.
      const login =
        spec.registryLogin === undefined
          ? undefined
          : await this.#logins.open(spec.registryLogin, spec.image);
      const pod = await this.#client.createPod(this.#namespace, runPod(spec, settings, attachment));
      created = true;
      if (login !== undefined) {
        // The kubelet pulls the agent's image after prepare, with the Secret by then.
        await this.#client.createSecret(this.#namespace, {
          apiVersion: "v1",
          kind: "Secret",
          type: "kubernetes.io/dockerconfigjson",
          metadata: {
            name: pullSecretName(name),
            labels: pod.metadata.labels ?? {},
            ownerReferences: [
              { apiVersion: "v1", kind: "Pod", name, uid: pod.metadata.uid, controller: true },
            ],
          },
          data: { ".dockerconfigjson": Buffer.from(dockerConfigJson(login)).toString("base64") },
        });
      }

      // 1. prepare: the pod has its address once prepare runs.
      const started = await this.#until(run, name, "prepare", this.#settings.startTimeoutSeconds, {
        running: true,
      });
      if (egress) {
        await this.#egress.register(
          {
            runId: spec.runId,
            hosts: spec.egress,
            models: spec.models,
            mcp: spec.mcp,
            registries: spec.registries,
            allowedModels: spec.allowedModels,
            about: spec.about,
          },
          podAddress(started),
        );
      }
      if (spec.files.length > 0) {
        const owner = { uid: this.#settings.uid, gid: this.#settings.gid };
        await this.#untar(run, name, POD_PATHS.home, homeArchive(spec, this.#settings.home, owner));
      }
      const input = await this.#bundles.read(spec.workspace.bundle);
      await this.#untar(
        run,
        name,
        POD_PATHS.transfer,
        packTar([
          { name: "input.bundle", content: input, mode: 0o600 },
          { name: READY_FILE, content: Buffer.alloc(0), mode: 0o600 },
        ]),
      );
      const prepared = await this.#until(
        run,
        name,
        "prepare",
        this.#settings.helperTimeoutSeconds,
        {},
      );
      await this.#forward(name, "prepare", false, (line) => emit("stderr", `[prepare] ${line}`));
      if (terminated(prepared, "prepare")?.exitCode !== 0) {
        throw new RunEnded({
          type: "end",
          reason: "error",
          message: "preparing the workspace failed",
        });
      }

      // 2. agent, 3. collect
      end = await this.#agentAndResult(
        {
          runId: spec.runId,
          branch: spec.workspace.branch,
          timeoutMs: spec.limits.timeoutSeconds * 1000,
        },
        run,
        name,
        emit,
      );
    } catch (error) {
      end = this.#endOf(error, run, spec.runId);
    }
    await this.#end(spec.runId, name, egress, created, end, run, () => {
      ended = true;
    });
  }

  /**
   * Follows the run pod of another runner, such as that of a server that is
   * gone, from its agent on, as its own runner would have. Fails if there is
   * no such pod, if it is not that far, or if its runner did not note enough.
   */
  async adopt(runId: string): Promise<RunHandle> {
    if (this.#active.has(runId)) throw new Error(`run ${runId} is followed here already`);
    const name = podName(this.#settings.instance, runId);
    const pod = await this.#client.getPod(this.#namespace, name);
    if (pod === undefined || pod.metadata.deletionTimestamp !== undefined) {
      throw new Error(`run ${runId} has no pod`);
    }
    const notes = pod.metadata.annotations ?? {};
    const branch = notes[ANNOTATION_BRANCH];
    const timeoutSeconds = Number(notes[ANNOTATION_TIMEOUT]);
    if (notes[LABEL_RUN] !== runId || branch === undefined || !(timeoutSeconds > 0)) {
      throw new Error(`the pod of run ${runId} does not say enough to follow it`);
    }
    if (pod.status?.phase !== "Running") {
      throw new Error(`the pod of run ${runId} is ${pod.status?.phase ?? "in no phase"}`);
    }
    const agent = stateOf(pod, "agent");
    const startedAt = Date.parse(agent?.running?.startedAt ?? "");
    if (agent?.terminated === undefined && !Number.isFinite(startedAt)) {
      // Its input went with its runner: it cannot be prepared again.
      throw new Error(`run ${runId} cannot be followed: its agent has not started`);
    }
    const job: Job = {
      runId,
      branch,
      timeoutMs:
        agent?.terminated !== undefined
          ? undefined
          : Math.max(0, startedAt + timeoutSeconds * 1000 - Date.now()),
      since: new Date().toISOString(),
    };
    const egress = notes[ANNOTATION_EGRESS] === "true";
    if (egress) await this.#followEgress(runId, pod);
    const run = new ActiveRun();
    this.#active.set(runId, run);
    this.#logger.info("following the run pod of another runner", { runId });
    void this.#resume(job, egress, run, name).finally(() => this.#active.delete(runId));
    return {
      runId,
      events: () => run.events.read(),
      cancel: async () => {
        run.stop ??= "cancelled";
        run.cancelled.abort(new Error("cancelled"));
      },
    };
  }

  /** Keeps an adopted run registered with the egress proxy, also after the proxy restarts. */
  async #followEgress(runId: string, pod: Pod): Promise<void> {
    const note = pod.metadata.annotations?.[ANNOTATION_EGRESS_REQUEST];
    if (note === undefined) {
      // A pod of an older runner: still registered, unless the proxy restarted.
      this.#logger.warn("the run pod does not say what it may reach: not registered again", {
        runId,
      });
      return;
    }
    try {
      const request = JSON.parse(note) as Omit<EgressRequest, "network" | "runId">;
      await this.#egress.follow({ ...request, runId }, podAddress(pod));
    } catch (error) {
      this.#logger.warn("cannot keep the run registered with the egress proxy", {
        runId,
        error: describe(error),
      });
    }
  }

  async #resume(job: Job, egress: boolean, run: ActiveRun, name: string): Promise<void> {
    let ended = false;
    const emit = (stream: OutputStream, line: string) => {
      if (!ended) run.events.push({ type: "output", stream, line });
    };
    emit("stderr", "[nightmill] the runner that started this run is gone: followed from here on");
    let end: End;
    try {
      end = await this.#agentAndResult(job, run, name, emit);
    } catch (error) {
      end = this.#endOf(error, run, job.runId);
    }
    await this.#end(job.runId, name, egress, true, end, run, () => {
      ended = true;
    });
  }

  /** The agent until it ends, then its result, unless a human cancelled the run. */
  async #agentAndResult(
    job: Job,
    run: ActiveRun,
    name: string,
    emit: (stream: OutputStream, line: string) => void,
  ): Promise<End> {
    let end = await this.#agent(job, run, name, emit);
    if (end.reason !== "cancelled") {
      const bundle = await this.#collect(job, run, name, emit);
      if (bundle !== undefined) end.resultBundle = await this.#bundles.write(job.runId, bundle);
      else if (run.stop === "cancelled") end = { type: "end", reason: "cancelled" };
      else end.message = "collecting the result failed";
    }
    return end;
  }

  #endOf(error: unknown, run: ActiveRun, runId: string): End {
    if (error instanceof RunEnded) return error.end;
    if (run.stop === "cancelled") return { type: "end", reason: "cancelled" };
    this.#logger.error("run failed", { runId, error: String(error) });
    return { type: "end", reason: "error", message: describe(error) };
  }

  async #end(
    runId: string,
    name: string,
    egress: boolean,
    created: boolean,
    end: End,
    run: ActiveRun,
    stopOutput: () => void,
  ): Promise<void> {
    const { problems, usage } = await this.#cleanup(runId, name, egress, created);
    if (usage.length > 0) end.usage = usage;
    if (problems.length > 0) {
      end.message = [end.message, `cleanup failed: ${problems.join("; ")}`]
        .filter(Boolean)
        .join("; ");
    }
    stopOutput();
    run.events.push(end);
    run.events.close();
  }

  /** Runs the agent until it ends, its time limit, or a cancel. */
  async #agent(
    job: Job,
    run: ActiveRun,
    name: string,
    emit: (stream: OutputStream, line: string) => void,
  ): Promise<End> {
    await this.#until(run, name, "agent", this.#settings.startTimeoutSeconds, { running: true });
    // Kubernetes gives stdout and stderr as one stream. Never fails.
    const output = this.#forward(name, "agent", true, (line) => emit("stdout", line), job.since);
    const timer =
      job.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            run.stop ??= "timeout";
            void this.#exec(name, ["/bin/sh", "-c", STOP_SCRIPT], {}).catch((error: unknown) => {
              this.#logger.warn("cannot stop the agent", {
                runId: job.runId,
                error: String(error),
              });
            });
          }, job.timeoutMs);
    let pod: Pod;
    try {
      pod = await this.#until(run, name, "agent", undefined, {});
    } catch (error) {
      if (run.stop === "timeout" && !(error instanceof RunEnded)) {
        throw new RunEnded({ type: "end", reason: "timeout", message: describe(error) });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    await output;
    const state = terminated(pod, "agent");
    const reason: RunEndReason =
      run.stop ?? (state?.reason === "OOMKilled" ? "out-of-memory" : "exited");
    // A time limit ends the agent only; the work so far is still collected.
    if (run.stop === "timeout") run.stop = undefined;
    return { type: "end", reason, exitCode: state?.exitCode ?? -1 };
  }

  async #collect(
    job: Job,
    run: ActiveRun,
    name: string,
    emit: (stream: OutputStream, line: string) => void,
  ): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    const limit = new AbortController();
    const errors = new LineEmitter(this.#settings.maxLineLength, (line) =>
      emit("stderr", `[collect] ${line}`),
    );
    try {
      const { exitCode } = await this.#exec(
        name,
        ["/bin/sh", "-c", COLLECT_SCRIPT, "collect", job.branch, job.runId],
        {
          onStdout: (chunk) => {
            size += chunk.length;
            if (size > this.#settings.maxBundleBytes) {
              limit.abort(
                new Error(`the result is larger than ${this.#settings.maxBundleBytes} bytes`),
              );
            } else chunks.push(chunk);
          },
          onStderr: (chunk) => errors.push(chunk),
          signal: AbortSignal.any([
            limit.signal,
            run.cancelled.signal,
            AbortSignal.timeout(this.#settings.helperTimeoutSeconds * 1000),
          ]),
        },
      );
      errors.end();
      return exitCode === 0 ? Buffer.concat(chunks) : undefined;
    } catch (error) {
      errors.end();
      if (run.stop !== "cancelled") emit("stderr", `[collect] ${describe(error)}`);
      return undefined;
    }
  }

  /** Unpacks an archive in a directory of the prepare container. */
  async #untar(run: ActiveRun, name: string, directory: string, archive: Buffer): Promise<void> {
    let errors = "";
    const command = ["/bin/sh", "-c", 'mkdir -p -m 700 "$1" && exec tar -x -f - -C "$1"'];
    const { exitCode } = await this.#exec(name, [...command, "untar", directory], {
      container: "prepare",
      stdin: archive,
      onStderr: (chunk) => {
        errors += chunk.toString("utf8").slice(0, 2000);
      },
      signal: AbortSignal.any([
        run.cancelled.signal,
        AbortSignal.timeout(this.#settings.helperTimeoutSeconds * 1000),
      ]),
    });
    if (exitCode !== 0) throw new Error(`sending the input failed: ${errors.trim()}`);
  }

  #exec(
    name: string,
    command: string[],
    io: Parameters<KubernetesClient["exec"]>[4] & { container?: string },
  ) {
    const { container = "collect", ...rest } = io;
    return this.#client.exec(this.#namespace, name, container, command, rest);
  }

  /** Forwards a container's output, line by line. */
  async #forward(
    name: string,
    container: string,
    follow: boolean,
    onLine: (line: string) => void,
    sinceTime?: string,
  ): Promise<void> {
    let body: Readable;
    try {
      body = await this.#client.logs(this.#namespace, name, container, {
        follow,
        ...(sinceTime !== undefined && { sinceTime }),
      });
    } catch (error) {
      onLine(`[nightmill] cannot read the output: ${describe(error)}`);
      return;
    }
    const lines = new LineEmitter(this.#settings.maxLineLength, onLine);
    try {
      for await (const chunk of body) lines.push(chunk as Buffer);
    } catch {
      // The pod was deleted, as on a cancel: what came so far is kept.
    }
    lines.end();
  }

  /**
   * Reads the pod until a container runs (`running`) or has ended, within a
   * time limit. Fails if the pod or the container cannot get there.
   */
  async #until(
    run: ActiveRun,
    name: string,
    container: "prepare" | "agent",
    timeoutSeconds: number | undefined,
    want: { running?: boolean },
  ): Promise<Pod> {
    const deadline = timeoutSeconds === undefined ? undefined : Date.now() + timeoutSeconds * 1000;
    let stopping: number | undefined;
    for (;;) {
      if (run.stop === "cancelled") throw new RunEnded({ type: "end", reason: "cancelled" });
      if (run.stop === "timeout") stopping ??= Date.now();
      if (stopping !== undefined && Date.now() - stopping > STOP_GRACE_MS) {
        throw new RunEnded({
          type: "end",
          reason: "timeout",
          message: "the agent did not end after its time limit",
        });
      }
      const pod = await this.#client.getPod(this.#namespace, name);
      if (pod === undefined || pod.metadata.deletionTimestamp !== undefined) {
        throw new Error("the run's pod is gone");
      }
      const state = stateOf(pod, container);
      if (state?.terminated !== undefined) return pod;
      if (want.running && state?.running !== undefined) return pod;
      const waiting = state?.waiting;
      if (waiting?.reason !== undefined && STUCK.has(waiting.reason)) {
        throw new Error(`${container}: ${waiting.reason}: ${waiting.message ?? ""}`.trim());
      }
      if (pod.status?.phase === "Failed") {
        throw new Error(
          `the run's pod failed: ${pod.status.reason ?? ""} ${pod.status.message ?? ""}`.trim(),
        );
      }
      if (deadline !== undefined && Date.now() > deadline) {
        const why = waiting?.reason ?? unscheduled(pod) ?? "it did not get there in time";
        throw new Error(`${container} did not ${want.running ? "start" : "end"}: ${why}`);
      }
      await sleep(this.#pollMs, undefined, { signal: run.cancelled.signal }).catch(() => {});
    }
  }

  async #cleanup(
    runId: string,
    name: string,
    egress: boolean,
    created: boolean,
  ): Promise<{ problems: string[]; usage: ModelUsage[] }> {
    const problems: string[] = [];
    let usage: ModelUsage[] = [];
    // The egress closes first: the pod's address may go to another pod once it is deleted.
    if (egress) {
      try {
        usage = await this.#egress.close(runId);
      } catch (error) {
        this.#logger.warn("cleanup failed", { runId, what: "egress", error: String(error) });
        problems.push(`egress: ${describe(error)}`);
      }
    }
    if (created) {
      try {
        await this.#client.deletePod(this.#namespace, name);
      } catch (error) {
        this.#logger.warn("cleanup failed", { runId, what: "pod", error: String(error) });
        problems.push(`pod: ${describe(error)}`);
      }
    }
    return { problems, usage };
  }
}

/** Splits output into lines, within a length limit. */
class LineEmitter {
  readonly #decoder = new StringDecoder("utf8");
  readonly #splitter: LineSplitter;
  readonly #onLine: (line: string) => void;

  constructor(maxLength: number, onLine: (line: string) => void) {
    this.#splitter = new LineSplitter(maxLength);
    this.#onLine = onLine;
  }

  push(chunk: Buffer): void {
    for (const line of this.#splitter.push(this.#decoder.write(chunk))) this.#onLine(line);
  }

  end(): void {
    for (const line of this.#splitter.push(this.#decoder.end())) this.#onLine(line);
    for (const line of this.#splitter.end()) this.#onLine(line);
  }
}

function stateOf(pod: Pod, container: string): ContainerState | undefined {
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ];
  return statuses.find((status) => status.name === container)?.state;
}

function terminated(pod: Pod, container: string) {
  return stateOf(pod, container)?.terminated;
}

function unscheduled(pod: Pod): string | undefined {
  const condition = pod.status?.conditions?.find((c) => c.type === "PodScheduled");
  return condition?.status === "False" ? (condition.message ?? condition.reason) : undefined;
}

function podAddress(pod: Pod): string {
  const address = pod.status?.podIP;
  if (address === undefined) throw new Error("the run's pod has no address");
  return address;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
