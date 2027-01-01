import { Readable } from "node:stream";
import type { RunnerEvent } from "@nightmill/sdk";
import { newSealingKey, registryLoginSeal, SealingKey, sealSecret } from "@nightmill/sdk/sealed";
import { describe, expect, it } from "vitest";
import type { BundleStore } from "./bundle-store.js";
import { LABEL_INSTANCE, LABEL_RUN, LABEL_RUNNER } from "./containers.js";
import type { KubernetesClient, Pod } from "./kubernetes/client.js";
import type { PodEgress } from "./kubernetes/egress.js";
import { KubernetesRunner, runnerLabel } from "./kubernetes-runner.js";
import { RegistryLogins } from "./registry-logins.js";

const digest = `sha256:${"ab".repeat(32)}`;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function pod(runId: string, runner: string | undefined, phase: string, created = 60): Pod {
  return {
    metadata: {
      name: `nightmill-run-${runId}`,
      labels: { [LABEL_INSTANCE]: "nightmill", ...(runner ? { [LABEL_RUNNER]: runner } : {}) },
      annotations: { [LABEL_RUN]: runId },
      creationTimestamp: minutesAgo(created),
    },
    status: { phase },
  };
}

function setUp(pods: Pod[]) {
  const deleted: string[] = [];
  const closed: string[] = [];
  const client = {
    listPods: async () => pods,
    deletePod: async (_: string, name: string) => {
      deleted.push(name);
    },
  } as unknown as KubernetesClient;
  const egress: PodEgress = {
    attachment: async () => ({ env: {}, hosts: {} }),
    register: async () => {},
    follow: async () => {},
    close: async (runId) => {
      closed.push(runId);
      return [];
    },
  };
  const runner = new KubernetesRunner(
    { helperImage: `registry.example/helper@${digest}` },
    { client, bundles: {} as BundleStore, egress, runnerId: "server-a" },
  );
  return { runner, deleted, closed };
}

describe("run pods that no runner follows", () => {
  const pods = [
    pod("mine", "server-a", "Running"),
    pod("theirs", "server-b", "Running"),
    pod("theirs-ended", "server-b", "Failed"),
    pod("theirs-new", "server-b", "Running", 1),
    pod("unlabelled", undefined, "Running"),
  ];

  it("at the start, removes only its own and those that ended: other servers' runs go on", async () => {
    const { runner, deleted, closed } = setUp(pods);
    expect(await runner.removeOrphans()).toBe(2);
    expect(deleted).toEqual(["nightmill-run-mine", "nightmill-run-theirs-ended"]);
    expect(closed).toEqual(["mine", "theirs-ended"]);
  });

  it("later, also those whose runs are over, but not those of the last minutes", async () => {
    const { runner, deleted } = setUp(pods);
    expect(await runner.removeStale(new Set(["unlabelled"]))).toBe(3);
    expect(deleted).toEqual([
      "nightmill-run-mine",
      "nightmill-run-theirs",
      "nightmill-run-theirs-ended",
    ]);
  });
});

describe("following the run pod of a runner that is gone", () => {
  const notes = {
    [LABEL_RUN]: "run-9",
    "io.nightmill.branch": "nightmill/ticket-9",
    "io.nightmill.timeout-seconds": "3600",
    "io.nightmill.egress": "true",
  };
  const agentPod = (state: object, annotations: Record<string, string> = notes): Pod => ({
    metadata: { name: "nightmill-run-9", annotations },
    status: { phase: "Running", containerStatuses: [{ name: "agent", state }] },
  });

  function cluster(pods: Pod[]) {
    const calls: string[] = [];
    let looks = 0;
    const client = {
      getPod: async () => pods[Math.min(looks++, pods.length - 1)],
      logs: async (_: string, __: string, container: string, options: { sinceTime?: string }) => {
        calls.push(`logs ${container} since ${options.sinceTime ? "now" : "start"}`);
        return Readable.from([Buffer.from("still working\n")]);
      },
      exec: async (
        _: string,
        __: string,
        container: string,
        command: string[],
        io: { onStdout?: (chunk: Buffer) => void },
      ) => {
        calls.push(`exec ${container} ${command.slice(-2).join(" ")}`);
        io.onStdout?.(Buffer.from("BUNDLE"));
        return { exitCode: 0 };
      },
      deletePod: async (_: string, name: string) => {
        calls.push(`delete ${name}`);
      },
    } as unknown as KubernetesClient;
    const bundles = {
      write: async (runId: string, bundle: Buffer) => `file:///bundles/${runId}-${bundle}`,
    } as unknown as BundleStore;
    const egress: PodEgress = {
      attachment: async () => ({ env: {}, hosts: {} }),
      register: async () => {},
      follow: async (request, address) => {
        calls.push(`follow ${request.runId} ${address} ${request.hosts.join(",")}`);
      },
      close: async (runId) => {
        calls.push(`egress ${runId}`);
        return [];
      },
    };
    const runner = new KubernetesRunner(
      { helperImage: `registry.example/helper@${digest}` },
      { client, bundles, egress, runnerId: "server-b", pollMs: 1 },
    );
    return { runner, calls };
  }

  async function events(handle: { events(): AsyncIterable<RunnerEvent> }) {
    const seen: RunnerEvent[] = [];
    for await (const event of handle.events()) seen.push(event);
    return seen;
  }

  it("follows the agent from now, collects its result and cleans up, as its runner would have", async () => {
    const { runner, calls } = cluster([
      agentPod({ running: { startedAt: minutesAgo(5) } }),
      agentPod({ running: { startedAt: minutesAgo(5) } }),
      agentPod({ terminated: { exitCode: 0 } }),
    ]);
    const seen = await events(await runner.adopt("run-9"));
    expect(seen.at(-1)).toEqual({
      type: "end",
      reason: "exited",
      exitCode: 0,
      resultBundle: "file:///bundles/run-9-BUNDLE",
    });
    expect(seen.filter((e) => e.type === "output").map((e) => e.line)).toEqual([
      expect.stringContaining("followed from here on"),
      "still working",
    ]);
    expect(calls).toEqual([
      "logs agent since now",
      "exec collect nightmill/ticket-9 run-9",
      "egress run-9",
      expect.stringMatching(/^delete nightmill-run-/),
    ]);
  });

  it("keeps the run registered with the egress proxy, as its pod says", async () => {
    const request = {
      hosts: ["registry.npmjs.org"],
      models: ["anthropic"],
      mcp: [],
      about: { project: "shop", stage: "implement", agent: "a", model: "m", task: "t" },
    };
    const pod = agentPod(
      { running: { startedAt: minutesAgo(5) } },
      { ...notes, "io.nightmill.egress-request": JSON.stringify(request) },
    );
    pod.status = { ...pod.status, podIP: "10.1.2.3" };
    const { runner, calls } = cluster([pod, agentPod({ terminated: { exitCode: 0 } })]);
    await events(await runner.adopt("run-9"));
    expect(calls[0]).toBe("follow run-9 10.1.2.3 registry.npmjs.org");
    expect(calls).toContain("egress run-9");
  });

  it("collects at once when the agent has ended", async () => {
    const { runner, calls } = cluster([agentPod({ terminated: { exitCode: 3 } })]);
    const seen = await events(await runner.adopt("run-9"));
    expect(seen.at(-1)).toMatchObject({ reason: "exited", exitCode: 3 });
    expect(calls).toContain("exec collect nightmill/ticket-9 run-9");
  });

  it.each([
    ["no pod", [] as Pod[], /no pod/],
    ["an agent that has not started", [agentPod({ waiting: {} })], /not started/],
    [
      "a pod of a runner that noted too little",
      [agentPod({ running: { startedAt: minutesAgo(1) } }, { [LABEL_RUN]: "run-9" })],
      /does not say enough/,
    ],
  ])("refuses %s", async (_what, pods, problem) => {
    const { runner } = cluster(pods.length > 0 ? pods : [undefined as unknown as Pod]);
    await expect(runner.adopt("run-9")).rejects.toThrow(problem);
  });
});

describe("a run whose image needs a registry login", () => {
  it("gets a pull Secret of its own, owned by its pod, made once the pod is there", async () => {
    const { privateKey, publicKey } = await newSealingKey();
    const logins = new RegistryLogins(await SealingKey.fromPem(privateKey));
    const made: { kind: string; body: Record<string, unknown> }[] = [];
    const client = {
      createPod: async (_: string, body: { metadata: { name: string } }) => {
        made.push({ kind: "pod", body });
        return { metadata: { ...body.metadata, uid: "uid-1" } };
      },
      createSecret: async (_: string, body: Record<string, unknown>) => {
        made.push({ kind: "secret", body });
      },
      // Enough: the pod never gets going here.
      getPod: async () => {
        throw new Error("stop here");
      },
      deletePod: async () => {},
    } as unknown as KubernetesClient;
    const runner = new KubernetesRunner(
      { helperImage: `registry.example/helper@${digest}` },
      { client, bundles: {} as BundleStore, runnerId: "server-a", pollMs: 1, logins },
    );
    expect(runner.sealingKey).toBe(publicKey);
    const image = `registry.example.com/agents/x@${digest}`;
    const handle = await runner.start({
      runId: "run-1",
      image,
      command: ["nightmill-agent"],
      env: {},
      files: [],
      workspace: { bundle: "file:runs/run-1/input.bundle", branch: "b", path: "/workspace" },
      egress: [],
      models: [],
      mcp: [],
      about: { project: "p", stage: "s", agent: "a", model: "m", task: "" },
      isolation: "gvisor",
      limits: { cpus: 1, memoryMb: 512, pids: 100, timeoutSeconds: 60 },
      registryLogin: {
        registry: "registry.example.com",
        username: "robot",
        password: await sealSecret(
          publicKey,
          registryLoginSeal("registry.example.com", "robot"),
          "tok",
        ),
      },
    });
    for await (const _ of handle.events());
    expect(made.map(({ kind }) => kind)).toEqual(["pod", "secret"]);
    const [pod, secret] = made.map(({ body }) => body) as [
      { metadata: { name: string }; spec: { imagePullSecrets: { name: string }[] } },
      {
        type: string;
        metadata: { name: string; ownerReferences: { kind: string; uid: string }[] };
        data: Record<string, string>;
      },
    ];
    expect(pod.spec.imagePullSecrets).toEqual([{ name: `${pod.metadata.name}-pull` }]);
    expect(secret.metadata.name).toBe(`${pod.metadata.name}-pull`);
    expect(secret.type).toBe("kubernetes.io/dockerconfigjson");
    expect(secret.metadata.ownerReferences).toMatchObject([{ kind: "Pod", uid: "uid-1" }]);
    const config = JSON.parse(
      Buffer.from(secret.data[".dockerconfigjson"] ?? "", "base64").toString(),
    );
    expect(config.auths["registry.example.com"]).toMatchObject({
      username: "robot",
      password: "tok",
    });
  });
});

describe("runnerLabel", () => {
  it("makes a label value of a host's name", () => {
    expect(runnerLabel("nightmill-server-7d9f-x2k")).toBe("nightmill-server-7d9f-x2k");
    expect(runnerLabel("My_Host.local")).toBe("my-host.local");
    expect(runnerLabel("x".repeat(80))).toHaveLength(63);
    expect(runnerLabel("--")).toBe("runner");
  });
});
