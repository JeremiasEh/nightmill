import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ModelAccess,
  ModelAccessError,
  type RunHandle,
  type Runner,
  type RunnerEvent,
  RunRejectedError,
  type RunSpec,
  Secret,
} from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Channel } from "../channel.js";
import { RemoteRunner, RunnerServiceError } from "./client.js";
import { RunnerServiceConfig } from "./config.js";
import { RunLog } from "./run-log.js";
import { RunnerService, type RunnerServiceSettingsInput } from "./server.js";

const TOKEN = "t".repeat(40);
const digest = `sha256:${"ab".repeat(32)}`;

function spec(runId: string, changes: Partial<RunSpec> = {}): RunSpec {
  return {
    runId,
    image: `agent@${digest}`,
    command: ["true"],
    env: {},
    files: [],
    workspace: { bundle: "file:input.bundle", branch: "nightmill/t-1", path: "/work" },
    egress: [],
    models: [],
    mcp: [],
    about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
    isolation: "gvisor",
    limits: { cpus: 1, memoryMb: 256, pids: 64, timeoutSeconds: 60 },
    ...changes,
  };
}

/** A runner whose runs the test drives by hand. */
class FakeRunner implements Runner {
  readonly isolations = ["gvisor"] as const;
  readonly credentials = new Map<string, unknown>();
  readonly modelAccess: ModelAccess = {
    status: async () => ({
      sealingKey: "public",
      credentials: {
        anthropic: {
          name: "anthropic_api_key",
          source: this.credentials.has("anthropic_api_key") ? "sealed" : "missing",
        },
      },
    }),
    set: async (name, sealed) => {
      if (name !== "anthropic_api_key") {
        throw new ModelAccessError(404, `no model provider reads the credential ${name}`);
      }
      this.credentials.set(name, sealed);
    },
    setProvider: async (name, provider) => {
      if (name === "anthropic") throw new ModelAccessError(409, "the config file sets anthropic");
      this.providers.set(name, provider);
    },
    removeProvider: async (name) => {
      this.providers.delete(name);
    },
    setRegistry: async (name, registry) => {
      if (name === "files")
        throw new ModelAccessError(409, "files is set in the proxy's config file");
      this.packageRegistries.set(name, registry);
    },
    removeRegistry: async (name) => {
      this.packageRegistries.delete(name);
    },
    models: async (name) => {
      if (name === "down") throw new ModelAccessError(502, "cannot reach the model provider down");
      return ["claude-opus-5-5", "claude-haiku-5-5"];
    },
  };
  readonly providers = new Map<string, unknown>();
  readonly packageRegistries = new Map<string, unknown>();
  readonly runs = new Map<string, { events: Channel<RunnerEvent>; cancelled: boolean }>();

  async start(run: RunSpec): Promise<RunHandle> {
    if (run.command[0] === "reject") throw new RunRejectedError(["command: not allowed"]);
    if (run.command[0] === "crash") throw new Error("boom with details");
    const state = { events: new Channel<RunnerEvent>(), cancelled: false };
    this.runs.set(run.runId, state);
    return {
      runId: run.runId,
      events: () => state.events.read(),
      cancel: async () => {
        if (state.cancelled) return;
        state.cancelled = true;
        state.events.push({ type: "end", reason: "cancelled", exitCode: 137 });
        state.events.close();
      },
    };
  }

  emit(runId: string, event: RunnerEvent): void {
    const run = this.runs.get(runId);
    if (run === undefined) throw new Error(`no run ${runId}`);
    run.events.push(event);
    if (event.type === "end") run.events.close();
  }
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

/** A raw request, to test what the client never sends. */
function raw(
  socketPath: string,
  method: string,
  path: string,
  options: { token?: string; body?: string; contentType?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined)
      headers["content-type"] = options.contentType ?? "application/json";
    const outgoing = request({ socketPath, method, path, headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}

describe("RunLog", () => {
  it("replays from any point and follows live events", async () => {
    const log = new RunLog(1024);
    log.push({ type: "output", stream: "stdout", line: "a" });
    const reading = all(log.read(0));
    log.push({ type: "output", stream: "stdout", line: "b" });
    log.push({ type: "end", reason: "exited", exitCode: 0 });
    expect((await reading).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await all(log.read(2))).map((e) => e.event.type)).toEqual(["end"]);
    expect(log.ended).toBe(true);
  });

  it("drops output beyond its size, with one notice, and keeps the end", async () => {
    const log = new RunLog(10);
    log.push({ type: "output", stream: "stdout", line: "12345" });
    log.push({ type: "output", stream: "stdout", line: "1234567" });
    log.push({ type: "output", stream: "stdout", line: "12345" });
    log.push({ type: "output", stream: "stdout", line: "x" });
    log.push({ type: "end", reason: "exited", exitCode: 0 });
    const events = (await all(log.read(0))).map((e) => e.event);
    expect(events).toEqual([
      { type: "output", stream: "stdout", line: "12345" },
      { type: "output", stream: "stdout", line: "12345" },
      {
        type: "output",
        stream: "stderr",
        line: "[nightmill] 2 output line(s) dropped: the run's log is full",
      },
      { type: "end", reason: "exited", exitCode: 0 },
    ]);
  });

  it("ignores events after the end", async () => {
    const log = new RunLog(1024);
    log.push({ type: "end", reason: "exited", exitCode: 0 });
    log.push({ type: "output", stream: "stdout", line: "late" });
    expect(log.lastSeq).toBe(1);
  });

  it("stops a live read when aborted", async () => {
    const log = new RunLog(1024);
    const abort = new AbortController();
    const reading = all(log.read(0, abort.signal));
    abort.abort();
    expect(await reading).toEqual([]);
  });
});

describe("RunnerService with RemoteRunner", () => {
  let directory: string;
  let socketPath: string;
  let fake: FakeRunner;
  let service: RunnerService;
  let client: RemoteRunner;

  async function serve(settings: RunnerServiceSettingsInput = {}) {
    fake = new FakeRunner();
    service = new RunnerService(fake, { token: new Secret(TOKEN), settings });
    await service.listen(socketPath);
    client = await RemoteRunner.connect({
      socketPath,
      token: new Secret(TOKEN),
      reconnectDelayMs: 10,
    });
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "nightmill-service-"));
    socketPath = join(directory, "runner.sock");
    await serve();
  });

  afterEach(async () => {
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("takes over a run that another runner started, once, if the runner can", async () => {
    await expect(client.attach("run-x")).rejects.toThrow(/unknown run/);
    let adoptions = 0;
    Object.assign(fake, {
      adopt: async (runId: string) => {
        adoptions++;
        if (runId !== "run-x") throw new Error("no pod");
        return {
          runId,
          events: async function* () {
            yield { type: "output", stream: "stdout", line: "going on" };
            yield { type: "end", reason: "exited", exitCode: 0 };
          },
          cancel: async () => {},
        };
      },
    });
    const [one, two] = await Promise.all([client.attach("run-x"), client.attach("run-x")]);
    expect(adoptions).toBe(1);
    const seen = [];
    for await (const event of one.events()) seen.push(event);
    expect(seen).toEqual([
      { type: "output", stream: "stdout", line: "going on" },
      { type: "end", reason: "exited", exitCode: 0 },
    ]);
    expect(two.runId).toBe("run-x");
    await expect(client.attach("run-y")).rejects.toThrow(/unknown run/);
  });

  it("passes the runs that go on to a runner that removes what others left behind", async () => {
    expect(await client.removeStale(["run-1"])).toBeUndefined();
    const seen: string[][] = [];
    Object.assign(fake, {
      removeStale: async (running: ReadonlySet<string>) => {
        seen.push([...running]);
        return 2;
      },
    });
    expect(await client.removeStale(["run-1", "run-2"])).toBe(2);
    expect(seen).toEqual([["run-1", "run-2"]]);
    await expect(client.removeStale(["../x"])).rejects.toThrow(/run ids/);
  });

  it("offers the runner's isolations", () => {
    expect(client.isolations).toEqual(["gvisor"]);
  });

  it("waits for a runner service that is still starting", async () => {
    await service.close();
    const later = join(directory, "later.sock");
    let waited = 0;
    const connecting = RemoteRunner.connect({
      socketPath: later,
      token: new Secret(TOKEN),
      waitSeconds: 10,
      onWait: () => waited++,
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await service.listen(later);
    expect((await connecting).isolations).toEqual(["gvisor"]);
    expect(waited).toBe(1);
    await expect(
      RemoteRunner.connect({ socketPath: join(directory, "none.sock"), token: new Secret(TOKEN) }),
    ).rejects.toThrow(/ENOENT/);
  });

  it("makes the socket usable by owner and group only", () => {
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
  });

  it("passes sealed model credentials on to the egress proxy", async () => {
    expect(await client.modelAccess.status()).toEqual({
      sealingKey: "public",
      credentials: { anthropic: { name: "anthropic_api_key", source: "missing" } },
    });
    await client.modelAccess.set("anthropic_api_key", { v: 1, data: "sealed" });
    expect(fake.credentials.get("anthropic_api_key")).toEqual({ v: 1, data: "sealed" });
    expect((await client.modelAccess.status()).credentials.anthropic?.source).toBe("sealed");
    // What the proxy refuses arrives as such, with its reason only.
    const refused = client.modelAccess.set("other_key", {});
    await expect(refused).rejects.toBeInstanceOf(ModelAccessError);
    await expect(refused).rejects.toMatchObject({
      status: 404,
      message: "no model provider reads the credential other_key",
    });
  });

  it("passes model providers set up in the web interface on to the egress proxy", async () => {
    await client.modelAccess.setProvider?.("ollama", { kind: "custom", upstream: "http://o/v1" });
    expect(fake.providers.get("ollama")).toEqual({ kind: "custom", upstream: "http://o/v1" });
    await expect(
      client.modelAccess.setProvider?.("anthropic", { kind: "anthropic" }),
    ).rejects.toMatchObject({
      status: 409,
      message: "the config file sets anthropic",
    });
    await client.modelAccess.removeProvider?.("ollama");
    expect(fake.providers.has("ollama")).toBe(false);
  });

  it("passes package registries set up in the web interface on to the egress proxy", async () => {
    const registry = { url: "https://npm.acme.test/", credential: "bearer", sealed: { v: 1 } };
    await client.modelAccess.setRegistry?.("npm", registry);
    expect(fake.packageRegistries.get("npm")).toEqual(registry);
    await expect(
      client.modelAccess.setRegistry?.("files", { url: "https://x/", credential: "none" }),
    ).rejects.toMatchObject({ status: 409, message: "files is set in the proxy's config file" });
    await client.modelAccess.removeRegistry?.("npm");
    expect(fake.packageRegistries.has("npm")).toBe(false);
  });

  it("passes on the models a provider lists", async () => {
    expect(await client.modelAccess.models?.("anthropic")).toEqual([
      "claude-opus-5-5",
      "claude-haiku-5-5",
    ]);
    await expect(client.modelAccess.models?.("down")).rejects.toMatchObject({
      status: 502,
      message: "cannot reach the model provider down",
    });
  });

  it("streams the events of a run to its end", async () => {
    const handle = await client.start(spec("run-1"));
    const reading = all(handle.events());
    fake.emit("run-1", { type: "output", stream: "stdout", line: "hello" });
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0, resultBundle: "file:r" });
    expect(await reading).toEqual([
      { type: "output", stream: "stdout", line: "hello" },
      { type: "end", reason: "exited", exitCode: 0, resultBundle: "file:r" },
    ]);
  });

  it("lets a restarted control plane attach to a run and read all events", async () => {
    await client.start(spec("run-1"));
    fake.emit("run-1", { type: "output", stream: "stdout", line: "before" });
    const again = await RemoteRunner.connect({ socketPath, token: new Secret(TOKEN) });
    const handle = await again.attach("run-1");
    const reading = all(handle.events());
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0 });
    expect((await reading).map((e) => e.type)).toEqual(["output", "end"]);
    await expect(again.attach("unknown")).rejects.toMatchObject({ status: 404 });
  });

  it("reads on after a lost connection, without gaps or repeats", async () => {
    const handle = await client.start(spec("run-1"));
    const events = handle.events()[Symbol.asyncIterator]();
    fake.emit("run-1", { type: "output", stream: "stdout", line: "1" });
    expect((await events.next()).value).toMatchObject({ line: "1" });
    // Cut every connection; the client reconnects with the last number it saw.
    service.dropConnections();
    fake.emit("run-1", { type: "output", stream: "stdout", line: "2" });
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0 });
    expect((await events.next()).value).toMatchObject({ line: "2" });
    expect((await events.next()).value).toMatchObject({ type: "end" });
    expect((await events.next()).done).toBe(true);
  });

  it("cancels a run", async () => {
    const handle = await client.start(spec("run-1"));
    await handle.cancel();
    expect(await all(handle.events())).toEqual([
      { type: "end", reason: "cancelled", exitCode: 137 },
    ]);
    // Cancelling an ended run is harmless.
    await handle.cancel();
  });

  it("passes on the runner's rejection with its problems", async () => {
    const error = await client.start(spec("run-1", { command: ["reject"] })).catch((e) => e);
    expect(error).toBeInstanceOf(RunRejectedError);
    expect(error.problems).toEqual(["command: not allowed"]);
  });

  it("rejects a spec of the wrong shape before the runner sees it", async () => {
    const bad = { ...spec("run-1"), isolation: "none", extra: true } as unknown as RunSpec;
    const error = await client.start(bad).catch((e) => e);
    expect(error).toBeInstanceOf(RunRejectedError);
    expect(error.problems.join("\n")).toMatch(/isolation/);
    expect(error.problems.join("\n")).toMatch(/extra/);
    expect(fake.runs.size).toBe(0);
  });

  it("does not reveal internal errors", async () => {
    const error = await client.start(spec("run-1", { command: ["crash"] })).catch((e) => e);
    expect(error).toBeInstanceOf(RunnerServiceError);
    expect(error.status).toBe(500);
    expect(error.message).not.toMatch(/boom/);
  });

  it("refuses a run id twice, even after the run ended", async () => {
    await client.start(spec("run-1"));
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0 });
    await expect(client.start(spec("run-1"))).rejects.toMatchObject({ status: 409 });
  });

  it("refuses runs beyond its limit", async () => {
    await service.close();
    await serve({ maxConcurrentRuns: 1 });
    await client.start(spec("run-1"));
    await expect(client.start(spec("run-2"))).rejects.toMatchObject({ status: 503 });
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0 });
    await all((await client.attach("run-1")).events());
    await client.start(spec("run-2"));
  });

  it("forgets ended runs after the retention time, but never running ones", async () => {
    await client.start(spec("run-1"));
    await client.start(spec("run-2"));
    fake.emit("run-1", { type: "end", reason: "exited", exitCode: 0 });
    await all((await client.attach("run-1")).events());
    service.sweep(Date.now() + 3600 * 1000);
    await expect(client.attach("run-1")).rejects.toMatchObject({ status: 404 });
    await client.attach("run-2");
  });

  it("ends a run with an error when the runner's events break off", async () => {
    await client.start(spec("run-1"));
    (fake.runs.get("run-1") as { events: Channel<RunnerEvent> }).events.close();
    const events = await all((await client.attach("run-1")).events());
    expect(events).toEqual([{ type: "end", reason: "error", message: "the runner lost the run" }]);
  });

  it("cancels active runs when it closes", async () => {
    await client.start(spec("run-1"));
    await service.close();
    expect(fake.runs.get("run-1")?.cancelled).toBe(true);
    await serve();
  });

  describe("on the wire", () => {
    it("requires the token", async () => {
      expect((await raw(socketPath, "GET", "/v1/health")).status).toBe(401);
      expect((await raw(socketPath, "GET", "/v1/health", { token: "wrong" })).status).toBe(401);
      expect((await raw(socketPath, "GET", "/v1/health", { token: TOKEN })).status).toBe(200);
      await expect(
        RemoteRunner.connect({ socketPath, token: new Secret("x".repeat(40)) }),
      ).rejects.toMatchObject({ status: 401 });
    });

    it("answers unknown paths and wrong methods", async () => {
      expect((await raw(socketPath, "GET", "/v1/nothing", { token: TOKEN })).status).toBe(404);
      expect((await raw(socketPath, "GET", "/health", { token: TOKEN })).status).toBe(404);
      expect((await raw(socketPath, "DELETE", "/v1/health", { token: TOKEN })).status).toBe(405);
      expect((await raw(socketPath, "GET", "/v1/runs", { token: TOKEN })).status).toBe(405);
    });

    it("refuses bodies that are not JSON or too large", async () => {
      const post = (body: string, contentType?: string) =>
        raw(socketPath, "POST", "/v1/runs", {
          token: TOKEN,
          body,
          ...(contentType ? { contentType } : {}),
        });
      expect((await post("{", "application/json")).status).toBe(400);
      expect((await post("{}", "text/plain")).status).toBe(415);
      await service.close();
      await serve({ maxRequestBytes: 100 });
      expect((await post(JSON.stringify(spec("run-1")))).status).toBe(413);
    });

    it("checks the `after` parameter", async () => {
      await client.start(spec("run-1"));
      const answer = await raw(socketPath, "GET", "/v1/runs/run-1/events?after=-1", {
        token: TOKEN,
      });
      expect(answer.status).toBe(400);
    });
  });

  it("replaces a stale socket but nothing else", async () => {
    await service.close();
    await serve();
    const file = join(directory, "not-a-socket");
    writeFileSync(file, "keep");
    const other = new RunnerService(new FakeRunner(), { token: new Secret(TOKEN) });
    await expect(other.listen(file)).rejects.toThrow(/not a socket/);
    await other.close();
  });
});

describe("RunnerService settings", () => {
  it("needs a long token", () => {
    expect(() => new RunnerService(new FakeRunner(), { token: new Secret("short") })).toThrow(
      /32 characters/,
    );
  });

  it("reads a config file with defaults", () => {
    const config = RunnerServiceConfig.parse({
      bundleDirectory: "/bundles",
      docker: { helperImage: `helper@${digest}` },
    });
    expect(config.socket).toBe("/run/nightmill/runner.sock");
    expect(config.tokenFile).toBe("/run/secrets/runner_token");
    expect(config.service.maxConcurrentRuns).toBe(4);
    expect(config.docker?.runtimes).toEqual({ gvisor: "runsc" });
    expect(() =>
      RunnerServiceConfig.parse({ bundleDirectory: "/b", docker: {}, typo: 1 }),
    ).toThrow();
  });

  it("takes Kubernetes instead of Docker, with the proxy's address", () => {
    const kubernetes = { helperImage: `registry.example/helper@${digest}` };
    const config = RunnerServiceConfig.parse({
      bundleDirectory: "/b",
      kubernetes,
      egress: { admin: { host: "nightmill-egress", port: 3129 }, proxyHost: "nightmill-egress" },
    });
    expect(config.kubernetes?.namespace).toBe("nightmill-runs");
    expect(config.kubernetes?.runtimeClasses).toEqual({ gvisor: "gvisor" });
    expect(config.kubernetes?.requireNetworkPolicy).toBe(true);
    // A cluster pulls images: an image id alone is not enough.
    expect(() =>
      RunnerServiceConfig.parse({ bundleDirectory: "/b", kubernetes: { helperImage: digest } }),
    ).toThrow(/registry/);
    expect(() => RunnerServiceConfig.parse({ bundleDirectory: "/b" })).toThrow(/either/);
    expect(() =>
      RunnerServiceConfig.parse({
        bundleDirectory: "/b",
        kubernetes,
        docker: { helperImage: `helper@${digest}` },
      }),
    ).toThrow(/either/);
    expect(() =>
      RunnerServiceConfig.parse({ bundleDirectory: "/b", kubernetes, egress: { container: "e" } }),
    ).toThrow(/proxyHost/);
  });
});
