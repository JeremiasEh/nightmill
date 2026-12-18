import { describe, expect, it } from "vitest";
import type { AgentRuntime } from "./agent.js";
import type { ModelProvider } from "./model.js";
import {
  definePlugin,
  type PluginContext,
  type PluginDefinition,
  PluginRegistry,
  SDK_VERSION,
} from "./plugin.js";
import type { Runner } from "./runner.js";
import type { ChangeRequest, ScmHost } from "./scm.js";
import { Secret } from "./secret.js";
import type { Tracker } from "./tracker.js";

const context: PluginContext = {
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  secret: async (name) => new Secret(`value-of-${name}`),
};

// One minimal in-memory plugin per kind. They exist so the typechecker
// verifies that the contracts can be implemented as documented.

const agent = definePlugin({
  manifest: { kind: "agent-runtime", name: "echo-agent", sdkVersion: SDK_VERSION },
  async create(): Promise<AgentRuntime> {
    return {
      image: "sha256:fake",
      invocation: (task) => ({
        image: `sha256:${"a".repeat(64)}`,
        command: ["echo", task.prompt],
        env: { MODEL_ENDPOINT: task.modelEndpoint },
        files: [],
        egress: [],
      }),
      parseLine: (line) => (line === "" ? [] : [{ type: "message", text: line }]),
    };
  },
});

const tracker = definePlugin({
  manifest: { kind: "tracker", name: "memory-tracker", sdkVersion: SDK_VERSION },
  async create(): Promise<Tracker> {
    const tickets = [{ externalId: "T-1", title: "First", body: "", labels: [] }];
    return {
      listTickets: async () => tickets,
      getTicket: async (id) => tickets.find((ticket) => ticket.externalId === id),
      reportProgress: async () => {},
      comment: async () => {},
    };
  },
});

const scm = definePlugin({
  manifest: { kind: "scm", name: "memory-scm", sdkVersion: SDK_VERSION },
  async create(_settings, { secret }): Promise<ScmHost> {
    const token = await secret("token");
    const open = new Map<string, ChangeRequest>();
    return {
      remote: async (repo) => ({
        url: `https://${repo.host}/${repo.path}.git`,
        headers: { Authorization: token },
      }),
      defaultBranch: async () => "main",
      mergeChangeRequest: async () => ({ merged: true }),
      findChangeRequest: async (_repo, head) => open.get(head),
      openChangeRequest: async (_repo, input) => {
        const request: ChangeRequest = {
          id: String(open.size + 1),
          number: open.size + 1,
          url: `https://example.test/cr/${open.size + 1}`,
          state: "open",
          title: input.title,
          head: input.head,
          base: input.base,
          headSha: "0".repeat(64),
          author: "nightmill",
          fromFork: false,
        };
        open.set(input.head, request);
        return request;
      },
      listChangeRequests: async () => [...open.values()],
      checks: async () => ({ state: "none", failures: [] }),
      reportCheck: async () => {},
      getChangeRequest: async (_repo, id) => {
        const found = [...open.values()].find((request) => request.id === id);
        if (found === undefined) throw new Error(`no change request ${id}`);
        return found;
      },
      updateChangeRequest: async (_repo, id, update) => {
        const found = [...open.values()].find((request) => request.id === id);
        if (found === undefined) throw new Error(`no change request ${id}`);
        return Object.assign(found, update);
      },
      listReviews: async () => [],
      comment: async () => {},
    };
  },
});

const runner = definePlugin({
  manifest: { kind: "runner", name: "noop-runner", sdkVersion: SDK_VERSION },
  async create(): Promise<Runner> {
    return {
      isolations: ["gvisor"],
      start: async (spec) => ({
        runId: spec.runId,
        async *events() {
          yield { type: "end", reason: "exited", exitCode: 0 };
        },
        cancel: async () => {},
      }),
    };
  },
});

const model = definePlugin({
  manifest: { kind: "model", name: "fake-model", sdkVersion: SDK_VERSION },
  async create(_settings, { secret }): Promise<ModelProvider> {
    const key = await secret("api-key");
    return {
      provider: "fake",
      upstream: "https://api.example.test",
      credential: async () => ({ type: "api-key", key }),
      authHeaders: (credential) =>
        credential.type === "api-key"
          ? { "x-api-key": credential.key }
          : credential.type === "oauth"
            ? { authorization: new Secret(`Bearer ${credential.accessToken.reveal()}`) }
            : {},
    };
  },
});

describe("definePlugin", () => {
  it("rejects invalid names and other SDK versions", () => {
    expect(() =>
      definePlugin({
        manifest: { kind: "tracker", name: "Bad_Name", sdkVersion: SDK_VERSION },
        create: tracker.create,
      }),
    ).toThrow("invalid plugin name `Bad_Name`");
    expect(() =>
      definePlugin({
        manifest: { kind: "tracker", name: "old", sdkVersion: SDK_VERSION + 1 },
        create: tracker.create,
      }),
    ).toThrow(`built for SDK version ${SDK_VERSION + 1}`);
  });

  it("rejects unknown kinds that bypass the types", () => {
    const definition = {
      manifest: { kind: "deploy", name: "k8s", sdkVersion: SDK_VERSION },
      create: tracker.create,
    } as unknown as PluginDefinition<"tracker">;
    expect(() => definePlugin(definition)).toThrow("unknown plugin kind `deploy`");
  });
});

describe("PluginRegistry", () => {
  const registry = new PluginRegistry();
  for (const definition of [agent, tracker, scm, runner, model] as PluginDefinition[]) {
    registry.register(definition);
  }

  it("finds plugins by kind and name", async () => {
    const instance = await registry.get("scm", "memory-scm").create({}, context);
    const remote = await instance.remote({ host: "example.test", path: "group/sub/app" });
    expect(remote.url).toBe("https://example.test/group/sub/app.git");
    expect(JSON.stringify(remote)).not.toContain("value-of-token");
  });

  it("keeps kinds apart", () => {
    expect(registry.names("tracker")).toEqual(["memory-tracker"]);
    expect(() => registry.get("tracker", "memory-scm")).toThrow(
      "no tracker plugin named `memory-scm`; available: memory-tracker",
    );
  });

  it("rejects a second plugin with the same kind and name", () => {
    expect(() => registry.register(tracker as PluginDefinition)).toThrow(
      "a tracker plugin named `memory-tracker` is already registered",
    );
  });

  it("lets a runner stream events that end with `end`", async () => {
    const instance = await registry.get("runner", "noop-runner").create({}, context);
    const handle = await instance.start({} as Parameters<Runner["start"]>[0]);
    const events = [];
    for await (const event of handle.events()) events.push(event);
    expect(events.at(-1)).toEqual({ type: "end", reason: "exited", exitCode: 0 });
  });
});
