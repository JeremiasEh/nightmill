import { posix } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  checkImageBuildSpec,
  checkRunSpec,
  type ImageBuilder,
  type ImageBuildSpec,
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
import {
  agentContainer,
  type BuildStep,
  type ContainerSettings,
  collectContainer,
  HELPER_PATHS,
  LABEL_INSTANCE,
  LABEL_MANAGED,
  LABEL_RUN,
  names,
  networkBody,
  overlaps,
  prepareContainer,
  type Step,
  volumeBody,
} from "./containers.js";
import { DockerClient } from "./docker/client.js";
import { Demuxer, LineSplitter, type OutputStream } from "./docker/stream.js";
import { packTar, type TarEntry, unpackTar } from "./docker/tar.js";
import { closedEgress, type EgressGateway, isReservedEnv } from "./egress.js";
import {
  BUILD_PATHS,
  buildContainer,
  imageConfig,
  imageKey,
  LABEL_BASE,
  LABEL_IMAGE,
  LABEL_PROJECT,
  limitBytes,
} from "./image-build.js";
import { DockerRunnerSettings, type DockerRunnerSettingsInput } from "./options.js";

export interface DockerRunnerDependencies {
  bundles: BundleStore;
  egress?: EgressGateway;
  logger?: Logger;
  /** For tests. */
  docker?: DockerClient;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const MAX_ENV_BYTES = 1024 * 1024;
/** The base image is copied, unpacked, flattened and imported, each time in full. */
const BUILD_SPACE_FACTOR = 4;

type Stop = "timeout" | "cancelled";
type Labelled = { Labels: Record<string, string>; [field: string]: unknown };

class ActiveRun {
  readonly events = new Channel<RunnerEvent>();
  stop: Stop | undefined;
  container: string | undefined;
}

/**
 * Runs on a Docker host, with gVisor (or another configured OCI runtime) for
 * isolation. See `containers.ts` for the steps of a run.
 */
export class DockerRunner implements Runner, ImageBuilder {
  readonly isolations: readonly Isolation[];
  readonly #settings: DockerRunnerSettings;
  readonly #docker: DockerClient;
  readonly #bundles: BundleStore;
  readonly #egress: EgressGateway;
  readonly #logger: Logger;
  readonly #active = new Map<string, ActiveRun>();
  /** Builds wait for each other: each needs much disk space for a while. */
  #lastBuild: Promise<unknown> = Promise.resolve();

  constructor(settings: DockerRunnerSettingsInput, dependencies: DockerRunnerDependencies) {
    this.#settings = DockerRunnerSettings.parse(settings);
    this.#docker = dependencies.docker ?? new DockerClient(this.#settings.socketPath);
    this.#bundles = dependencies.bundles;
    this.#egress = dependencies.egress ?? closedEgress;
    this.#logger = dependencies.logger ?? silent;
    this.isolations = Object.keys(this.#settings.runtimes) as Isolation[];
  }

  get modelAccess(): ModelAccess | undefined {
    return this.#egress.modelAccess;
  }

  /** Fails if Docker is unreachable or a configured runtime is unknown to it. */
  async verify(): Promise<void> {
    const known = await this.#docker.runtimes();
    const missing = Object.values(this.#settings.runtimes).filter((name) => !known.includes(name));
    if (missing.length > 0) {
      throw new Error(`Docker does not know the runtime(s) ${missing.join(", ")}`);
    }
  }

  /** Problems that keep a spec from running here; empty when it may run. */
  check(spec: RunSpec): string[] {
    const problems = checkRunSpec(spec, { allowInsecure: this.#settings.allowInsecure }).map(
      (problem) => `${problem.field}: ${problem.message}`,
    );
    if (this.#settings.runtimes[spec.isolation] === undefined) {
      problems.push(`isolation: \`${spec.isolation}\` is not offered by this runner`);
    }
    for (const name of Object.keys(spec.env)) {
      if (isReservedEnv(name)) problems.push(`env.${name}: set by the runner`);
    }
    if (this.#egress === closedEgress && spec.egress.length > 0) {
      problems.push("egress: this runner has no egress proxy configured");
    }
    if (this.#egress === closedEgress && spec.models.length > 0) {
      problems.push("models: this runner has no egress proxy configured");
    }
    if (this.#egress === closedEgress && spec.mcp.length > 0) {
      problems.push("mcp: this runner has no egress proxy configured");
    }
    if (posix.normalize(spec.workspace.path) === "/") {
      problems.push("workspace.path: must not be `/`");
    }
    if (overlaps(spec.workspace.path, this.#settings.home)) {
      problems.push(`workspace.path: must not overlap the home directory ${this.#settings.home}`);
    }
    spec.files.forEach((file, index) => {
      const path = posix.normalize(file.path);
      if (!path.startsWith(`${this.#settings.home}/`)) {
        problems.push(`files[${index}].path: must be inside ${this.#settings.home}`);
      }
    });
    if (this.#active.has(spec.runId)) {
      problems.push(`runId: run ${spec.runId} is already running`);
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
      cancel: async () => this.#stop(run, "cancelled"),
    };
  }

  /** Problems that keep an image from being built here; empty when it may be. */
  checkBuild(spec: ImageBuildSpec): string[] {
    const problems = checkImageBuildSpec(spec).map(({ field, message }) => `${field}: ${message}`);
    if (this.#settings.builderImage === undefined) {
      problems.push("this runner builds no images: `builderImage` is not configured");
    }
    if (spec.isolation === "container-insecure") {
      problems.push("isolation: images are only built behind a separate kernel");
    } else if (this.#settings.runtimes[spec.isolation] === undefined) {
      problems.push(`isolation: \`${spec.isolation}\` is not offered by this runner`);
    }
    if (this.#egress === closedEgress && spec.egress.length > 0) {
      problems.push("egress: this runner has no egress proxy configured");
    }
    if (this.#active.has(spec.buildId)) {
      problems.push(`buildId: ${spec.buildId} is already running`);
    }
    return [...new Set(problems)];
  }

  async buildImage(spec: ImageBuildSpec): Promise<RunHandle> {
    const problems = this.checkBuild(spec);
    if (problems.length > 0) throw new RunRejectedError(problems);
    const run = new ActiveRun();
    this.#active.set(spec.buildId, run);
    void this.#executeBuild(spec, run).finally(() => this.#active.delete(spec.buildId));
    return {
      runId: spec.buildId,
      events: () => run.events.read(),
      cancel: async () => this.#stop(run, "cancelled"),
    };
  }

  async #executeBuild(spec: ImageBuildSpec, run: ActiveRun): Promise<void> {
    let end: Extract<RunnerEvent, { type: "end" }>;
    try {
      const base = await this.#docker.inspectImage(spec.base);
      const key = imageKey(spec, base.Id);
      const build = this.#lastBuild.then(async () => {
        if (run.stop !== undefined) return { type: "end", reason: run.stop } as const;
        const [found] = await this.#docker.listImages(`${LABEL_IMAGE}=${key}`);
        if (found) return { type: "end", reason: "exited", exitCode: 0, image: found.Id } as const;
        await this.#removeOrphanedImages();
        await this.#checkDiskSpace(base.Size);
        return this.#build(spec, run, base.Id, base.Config.Env ?? []);
      });
      this.#lastBuild = build.catch(() => {});
      end = await build;
    } catch (error) {
      this.#logger.error("image build failed", { buildId: spec.buildId, error: String(error) });
      end = { type: "end", reason: run.stop ?? "error", message: describe(error) };
    }
    run.events.push(end);
    run.events.close();
  }

  async #build(
    spec: ImageBuildSpec,
    run: ActiveRun,
    baseId: string,
    baseEnv: string[],
  ): Promise<Extract<RunnerEvent, { type: "end" }>> {
    const { network, build: volume, container } = names(spec.buildId);
    const labels = { [LABEL_MANAGED]: "true", [LABEL_RUN]: spec.buildId };
    const created: { containers: string[]; network: boolean; volumes: string[] } = {
      containers: [],
      network: false,
      volumes: [],
    };
    const create = async (step: BuildStep, body: Labelled) => {
      const id = await this.#docker.createContainer(container(step), this.#own(body));
      created.containers.push(id);
      return id;
    };
    try {
      created.volumes.push(
        await this.#docker.createVolume(this.#own(volumeBody(spec.buildId, volume))),
      );
      await this.#docker.createNetwork(this.#own(networkBody(spec.buildId)));
      created.network = true;
      const attachment = await this.#egress.attach({
        runId: spec.buildId,
        network,
        hosts: spec.egress,
        models: [],
        mcp: [],
        about: spec.about,
      });
      const builder = await create(
        "build",
        buildContainer(
          spec,
          {
            runtime: this.#settings.runtimes[spec.isolation] as string,
            builderImage: this.#settings.builderImage as string,
            tmpSizeMb: this.#settings.tmpSizeMb,
          },
          { network, volume },
          attachment,
          baseEnv,
        ),
      );
      await this.#docker.putArchive(
        builder,
        BUILD_PATHS.work,
        packTar([{ name: "base/" }, { name: "context/" }]),
      );
      // Never started: only a way to the files of the base image.
      const source = await create("base", { Image: baseId, Cmd: ["none"], Labels: labels });
      await this.#docker.putArchive(
        builder,
        `${BUILD_PATHS.work}/base`,
        await this.#docker.exportContainer(source),
      );
      await this.#docker.putArchive(
        builder,
        `${BUILD_PATHS.work}/context`,
        await this.#bundles.read(spec.context),
      );
      const result = await this.#runStep(run, builder, spec.limits.timeoutSeconds, (stream, line) =>
        run.events.push({ type: "output", stream, line }),
      );
      if (result.stop !== undefined || result.oomKilled || result.exitCode !== 0) {
        const reason = result.stop ?? (result.oomKilled ? "out-of-memory" : "exited");
        return { type: "end", reason, exitCode: result.exitCode };
      }

      const env = await this.#docker.getArchive(builder, BUILD_PATHS.env, MAX_ENV_BYTES);
      const files: Readable = await this.#docker.streamArchive(builder, BUILD_PATHS.result);
      const limited = limitBytes(this.#settings.maxImageBytes, "the image");
      files.on("error", (error) => limited.destroy(error));
      limited.on("close", () => files.destroy());
      const imported = await this.#docker.importImage(files.pipe(limited));
      const shell = await create("image", { Image: imported, Cmd: ["none"], Labels: labels });
      const image = await this.#docker.commitContainer(
        shell,
        // Named only so that `docker image prune` keeps it.
        { repo: "nightmill/project-image", tag: imageKey(spec, baseId).slice(0, 32) },
        imageConfig(
          spec,
          baseId,
          env === undefined ? "" : (unpackTar(env).get("env")?.toString("utf8") ?? ""),
        ),
      );
      await this.#removeOtherImages(spec, baseId, image);
      return { type: "end", reason: "exited", exitCode: 0, image };
    } finally {
      await this.#cleanup(spec.buildId, network, created);
    }
  }

  /**
   * A full disk stops everything on this host, the database included. The
   * bundles are on Docker's disk if they are in a volume, as in the deployment.
   */
  async #checkDiskSpace(baseSize: number): Promise<void> {
    const free = await this.#bundles.freeBytes?.();
    const needed = baseSize * BUILD_SPACE_FACTOR;
    if (free === undefined || free >= needed) return;
    const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
    throw new Error(
      `not enough disk space to build the image: ${gb(free)} free, needs about ${gb(needed)}. ` +
        "`docker builder prune` and `docker image prune` may free some",
    );
  }

  /** Images of any project whose base image is gone, as after an update: no run can use them. */
  async #removeOrphanedImages(): Promise<void> {
    const gone = new Map<string, boolean>();
    for (const image of await this.#docker.listImages(LABEL_BASE)) {
      const base = image.Labels?.[LABEL_BASE];
      if (base === undefined) continue;
      if (!gone.has(base)) gone.set(base, !(await this.#docker.hasImage(base)));
      if (gone.get(base)) await this.#removeImage(image.Id);
    }
  }

  async #removeImage(id: string): Promise<void> {
    await this.#docker.removeImage(id).catch((error: unknown) => {
      this.#logger.warn("cannot remove an old image", { image: id, error: String(error) });
    });
  }

  /** Images the project no longer needs; one that a run uses stays until the next build. */
  async #removeOtherImages(spec: ImageBuildSpec, baseId: string, current: string): Promise<void> {
    for (const image of await this.#docker.listImages(`${LABEL_PROJECT}=${spec.project}`)) {
      if (image.Id === current || image.Labels?.[LABEL_BASE] !== baseId) continue;
      await this.#removeImage(image.Id);
    }
  }

  /**
   * Removes containers, networks and volumes of runs that are not active in
   * this process, such as runs interrupted by a crash. Call on startup. Other
   * instances on the same Docker host are left alone.
   */
  async removeOrphans(): Promise<number> {
    const label = `${LABEL_INSTANCE}=${this.#settings.instance}`;
    const orphan = (labels: Record<string, string>) => {
      const runId = labels[LABEL_RUN];
      return runId !== undefined && !this.#active.has(runId);
    };
    let removed = 0;
    for (const container of await this.#docker.listContainers(label)) {
      if (orphan(container.Labels)) {
        await this.#docker.removeContainer(container.Id);
        removed++;
      }
    }
    for (const network of await this.#docker.listNetworks(label)) {
      if (orphan(network.Labels)) {
        const runId = network.Labels[LABEL_RUN] as string;
        await this.#egress.detach(runId, network.Id);
        await this.#docker.removeNetwork(network.Id);
        removed++;
      }
    }
    for (const volume of await this.#docker.listVolumes(label)) {
      if (orphan(volume.Labels)) {
        await this.#docker.removeVolume(volume.Name);
        removed++;
      }
    }
    return removed;
  }

  /** Marks a Docker object as this instance's. */
  #own<T extends Labelled>(body: T): T {
    return { ...body, Labels: { ...body.Labels, [LABEL_INSTANCE]: this.#settings.instance } };
  }

  async #stop(run: ActiveRun, reason: Stop): Promise<void> {
    run.stop ??= reason;
    if (run.container !== undefined) await this.#docker.killContainer(run.container);
  }

  get #containerSettings(): Omit<ContainerSettings, "runtime"> {
    const { helperImage, uid, gid, home, tmpSizeMb } = this.#settings;
    return { helperImage, uid, gid, home, tmpSizeMb };
  }

  async #execute(spec: RunSpec, run: ActiveRun): Promise<void> {
    const settings: ContainerSettings = {
      ...this.#containerSettings,
      runtime: this.#settings.runtimes[spec.isolation] as string,
    };
    const { network, volumes, container } = names(spec.runId);
    const created: { containers: string[]; network: boolean; volumes: string[] } = {
      containers: [],
      network: false,
      volumes: [],
    };
    const emit = (stream: OutputStream, line: string) =>
      run.events.push({ type: "output", stream, line });

    let end: Extract<RunnerEvent, { type: "end" }>;
    try {
      for (const name of Object.values(volumes)) {
        created.volumes.push(
          await this.#docker.createVolume(this.#own(volumeBody(spec.runId, name))),
        );
      }
      await this.#docker.createNetwork(this.#own(networkBody(spec.runId)));
      created.network = true;
      const attachment = await this.#egress.attach({
        runId: spec.runId,
        network,
        hosts: spec.egress,
        models: spec.models,
        mcp: spec.mcp,
        about: spec.about,
      });

      const create = async (step: Step, body: Labelled) => {
        const id = await this.#docker.createContainer(container(step), this.#own(body));
        created.containers.push(id);
        return id;
      };

      // 1. prepare
      const prepare = await create("prepare", prepareContainer(spec, settings));
      const input = await this.#bundles.read(spec.workspace.bundle);
      await this.#docker.putArchive(
        prepare,
        HELPER_PATHS.transfer,
        packTar([{ name: "input.bundle", content: input, mode: 0o600, ...this.#owner }]),
      );
      if (spec.files.length > 0) {
        await this.#docker.putArchive(prepare, HELPER_PATHS.home, this.#homeArchive(spec));
      }
      const prepared = await this.#runStep(
        run,
        prepare,
        this.#settings.helperTimeoutSeconds,
        (_, line) => emit("stderr", `[prepare] ${line}`),
      );
      if (prepared.stop !== undefined) {
        end = { type: "end", reason: prepared.stop };
      } else if (prepared.exitCode !== 0) {
        end = { type: "end", reason: "error", message: "preparing the workspace failed" };
      } else {
        // 2. agent
        const agent = await create("agent", agentContainer(spec, settings, attachment));
        const result = await this.#runStep(run, agent, spec.limits.timeoutSeconds, emit);
        const reason: RunEndReason = result.stop ?? (result.oomKilled ? "out-of-memory" : "exited");
        end = { type: "end", reason, exitCode: result.exitCode };
        // A time limit ends the agent step only; the work so far is still collected.
        if (run.stop === "timeout") run.stop = undefined;

        // 3. collect, unless a human cancelled the run
        if (reason !== "cancelled") {
          const collect = await create("collect", collectContainer(spec, settings));
          const collected = await this.#runStep(
            run,
            collect,
            this.#settings.helperTimeoutSeconds,
            (_, line) => emit("stderr", `[collect] ${line}`),
          );
          const bundle =
            collected.exitCode === 0 && collected.stop === undefined
              ? await this.#readResult(collect)
              : undefined;
          if (bundle !== undefined) {
            end.resultBundle = await this.#bundles.write(spec.runId, bundle);
          } else if (collected.stop === "cancelled") {
            end = { type: "end", reason: "cancelled" };
          } else {
            end.message = "collecting the result failed";
          }
        }
      }
    } catch (error) {
      this.#logger.error("run failed", { runId: spec.runId, error: String(error) });
      end = { type: "end", reason: "error", message: describe(error) };
    }

    const { problems: cleanupProblems, usage } = await this.#cleanup(spec.runId, network, created);
    if (usage.length > 0) end.usage = usage;
    if (cleanupProblems.length > 0) {
      end.message = [end.message, `cleanup failed: ${cleanupProblems.join("; ")}`]
        .filter(Boolean)
        .join("; ");
    }
    run.events.push(end);
    run.events.close();
  }

  get #owner(): Pick<TarEntry, "uid" | "gid"> {
    return { uid: this.#settings.uid, gid: this.#settings.gid };
  }

  /** The run's files, as an archive relative to the home directory, with the parent directories. */
  #homeArchive(spec: RunSpec): Buffer {
    const directories = new Set<string>();
    const files: TarEntry[] = [];
    for (const file of spec.files) {
      const relative = posix.relative(this.#settings.home, posix.normalize(file.path));
      const parts = relative.split("/");
      for (let depth = 1; depth < parts.length; depth++) {
        directories.add(`${parts.slice(0, depth).join("/")}/`);
      }
      files.push({
        name: relative,
        content: Buffer.from(file.content),
        mode: 0o600,
        ...this.#owner,
      });
    }
    const directoryEntries = [...directories]
      .sort()
      .map((name): TarEntry => ({ name, mode: 0o700, ...this.#owner }));
    return packTar([...directoryEntries, ...files]);
  }

  async #readResult(collect: string): Promise<Buffer | undefined> {
    const archive = await this.#docker.getArchive(
      collect,
      `${HELPER_PATHS.transfer}/result.bundle`,
      this.#settings.maxBundleBytes + 64 * 1024,
    );
    return archive === undefined ? undefined : unpackTar(archive).get("result.bundle");
  }

  /** Starts a container, streams its output and waits for it, within a time limit. */
  async #runStep(
    run: ActiveRun,
    id: string,
    timeoutSeconds: number,
    onLine: (stream: OutputStream, line: string) => void,
  ): Promise<{ exitCode: number; oomKilled: boolean; stop: Stop | undefined }> {
    if (run.stop !== undefined) return { exitCode: -1, oomKilled: false, stop: run.stop };
    run.container = id;
    await this.#docker.startContainer(id);
    const timer = setTimeout(() => {
      void this.#stop(run, "timeout").catch(() => {});
    }, timeoutSeconds * 1000);
    try {
      // Cancelled between create and start: the kill went to nothing.
      if (run.stop !== undefined) await this.#docker.killContainer(id);
      const output = this.#stream(id, onLine);
      const exitCode = await this.#docker.waitContainer(id);
      await output;
      const state = (await this.#docker.inspectContainer(id)).State;
      return { exitCode, oomKilled: state.OOMKilled, stop: run.stop };
    } finally {
      clearTimeout(timer);
      run.container = undefined;
    }
  }

  async #stream(id: string, onLine: (stream: OutputStream, line: string) => void): Promise<void> {
    const demuxer = new Demuxer();
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const splitters = {
      stdout: new LineSplitter(this.#settings.maxLineLength),
      stderr: new LineSplitter(this.#settings.maxLineLength),
    };
    for await (const bytes of await this.#docker.logs(id)) {
      for (const chunk of demuxer.push(bytes as Buffer)) {
        for (const line of splitters[chunk.stream].push(decoders[chunk.stream].write(chunk.data))) {
          onLine(chunk.stream, line);
        }
      }
    }
    for (const stream of ["stdout", "stderr"] as const) {
      for (const line of splitters[stream].push(decoders[stream].end())) onLine(stream, line);
      for (const line of splitters[stream].end()) onLine(stream, line);
    }
  }

  async #cleanup(
    runId: string,
    network: string,
    created: { containers: string[]; network: boolean; volumes: string[] },
  ): Promise<{ problems: string[]; usage: ModelUsage[] }> {
    const problems: string[] = [];
    let usage: ModelUsage[] = [];
    const attempt = async (what: string, action: () => Promise<void>) => {
      try {
        await action();
      } catch (error) {
        this.#logger.warn("cleanup failed", { runId, what, error: String(error) });
        problems.push(`${what}: ${describe(error)}`);
      }
    };
    for (const id of created.containers) {
      await attempt("container", () => this.#docker.removeContainer(id));
    }
    if (created.network) {
      await attempt("usage", async () => {
        usage = await this.#egress.close(runId);
      });
      await attempt("egress", () => this.#egress.detach(runId, network));
      await attempt("network", () => this.#docker.removeNetwork(network));
    }
    for (const name of created.volumes) {
      await attempt("volume", () => this.#docker.removeVolume(name));
    }
    return { problems, usage };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
