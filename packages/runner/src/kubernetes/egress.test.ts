import { AdminServer, Registry } from "@nightmill/egress";
import { Secret } from "@nightmill/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { addSummaries, ProxyPodEgress } from "./egress.js";

const token = new Secret("t".repeat(40));
const about = { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" };
const request = {
  runId: "run-1",
  hosts: ["registry.npmjs.org"],
  models: ["anthropic"],
  mcp: [],
  about,
};
const usage = (input: number) => ({
  model: "anthropic/claude-opus-5-5",
  inputTokens: input,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWriteLongTokens: 0,
});

const servers: AdminServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A proxy replica's admin API at `host`, on `port` (0: any). */
async function replica(host: string, port = 0) {
  const registry = new Registry();
  const server = new AdminServer({ registry, providers: ["anthropic"], token });
  servers.push(server);
  return { registry, server, port: await server.listenTcp(port, host) };
}

describe("ProxyPodEgress with replicas", () => {
  it("registers each run with every replica, and adds up their traffic", async () => {
    const a = await replica("127.0.0.1");
    const b = await replica("127.0.0.2", a.port);
    const egress = new ProxyPodEgress(
      {
        admin: { host: "127.0.0.1", port: a.port },
        proxyHost: "localhost",
        replicas: "egress-replicas",
        token,
      },
      undefined,
      async () => ["127.0.0.1", "127.0.0.2"],
    );
    await egress.register(request, "10.0.0.7");
    for (const { registry } of [a, b]) {
      expect(registry.byAddress("10.0.0.7")?.registration.runId).toBe("run-1");
    }
    const first = a.registry.byAddress("10.0.0.7");
    const second = b.registry.byAddress("10.0.0.7");
    if (!first || !second) throw new Error("not registered");
    first.summary.requests = 3;
    first.summary.usage.push(usage(100));
    second.summary.requests = 2;
    second.summary.usage.push(usage(50));
    expect(await egress.close("run-1")).toEqual([{ ...usage(150), outputTokens: 2 }]);
    expect(a.registry.size + b.registry.size).toBe(0);
  });

  it("registers runs again with a replica that lacked them, such as one that restarted", async () => {
    const a = await replica("127.0.0.1");
    let addresses = ["127.0.0.1"];
    const egress = new ProxyPodEgress(
      { admin: { host: "127.0.0.1", port: a.port }, proxyHost: "localhost", replicas: "r", token },
      undefined,
      async () => addresses,
    );
    await egress.register(request, "10.0.0.7");
    const b = await replica("127.0.0.2", a.port);
    addresses = ["127.0.0.1", "127.0.0.2"];
    await egress.sync();
    expect(b.registry.byAddress("10.0.0.7")?.registration.runId).toBe("run-1");
    expect(a.registry.size).toBe(1);
    // A run that ended is not registered again.
    await egress.close("run-1");
    await egress.sync();
    expect(a.registry.size + b.registry.size).toBe(0);
  });

  it("registers runs again with a single proxy that restarted, and runs it follows for another runner", async () => {
    let proxy = await replica("127.0.0.1");
    const port = proxy.port;
    const egress = new ProxyPodEgress({
      admin: { host: "127.0.0.1", port },
      proxyHost: "localhost",
      token,
    });
    await egress.register(request, "10.0.0.7");
    // A run of a runner that is gone, already registered: still the one registration.
    await egress.follow({ ...request, runId: "run-2" }, "10.0.0.8");
    await egress.follow({ ...request, runId: "run-2" }, "10.0.0.8");
    expect(proxy.registry.size).toBe(2);

    await proxy.server.close();
    servers.splice(servers.indexOf(proxy.server), 1);
    proxy = await replica("127.0.0.1", port);
    expect(proxy.registry.size).toBe(0);
    await egress.sync();
    expect(proxy.registry.byAddress("10.0.0.7")?.registration.runId).toBe("run-1");
    expect(proxy.registry.byAddress("10.0.0.8")?.registration.runId).toBe("run-2");
    await egress.close("run-2");
    expect(proxy.registry.size).toBe(1);
  });

  it("refuses a run that a replica refuses, and leaves it on none", async () => {
    const a = await replica("127.0.0.1");
    const b = await replica("127.0.0.2", a.port);
    b.registry.register({ ...request, runId: "other", address: "10.0.0.7" });
    const egress = new ProxyPodEgress(
      { admin: { host: "127.0.0.1", port: a.port }, proxyHost: "localhost", replicas: "r", token },
      undefined,
      async () => ["127.0.0.1", "127.0.0.2"],
    );
    await expect(egress.register(request, "10.0.0.7")).rejects.toThrow(/another run/);
    expect(a.registry.size).toBe(0);
  });

  it("goes on with the replicas that answer", async () => {
    const a = await replica("127.0.0.1");
    const egress = new ProxyPodEgress(
      { admin: { host: "127.0.0.1", port: a.port }, proxyHost: "localhost", replicas: "r", token },
      undefined,
      // The second is gone, its address not yet out of the name service.
      async () => ["127.0.0.1", "127.0.0.3"],
    );
    await egress.register(request, "10.0.0.7");
    expect(a.registry.size).toBe(1);
    expect(await egress.close("run-1")).toEqual([]);
  });
});

describe("addSummaries", () => {
  it("adds up requests, bytes and tokens by model", () => {
    const one = { requests: 1, denied: 0, bytesSent: 10, bytesReceived: 20, usage: [usage(5)] };
    const other = {
      requests: 2,
      denied: 1,
      bytesSent: 1,
      bytesReceived: 2,
      usage: [usage(7), { ...usage(1), model: "openai/gpt" }],
    };
    expect(addSummaries(addSummaries(undefined, one), other)).toEqual({
      requests: 3,
      denied: 1,
      bytesSent: 11,
      bytesReceived: 22,
      usage: [
        { ...usage(12), outputTokens: 2 },
        { ...usage(1), model: "openai/gpt" },
      ],
    });
    expect(one.usage[0]?.inputTokens).toBe(5);
  });
});
