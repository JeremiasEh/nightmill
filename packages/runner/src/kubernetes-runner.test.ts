import { describe, expect, it } from "vitest";
import type { BundleStore } from "./bundle-store.js";
import { LABEL_INSTANCE, LABEL_RUN, LABEL_RUNNER } from "./containers.js";
import type { KubernetesClient, Pod } from "./kubernetes/client.js";
import type { PodEgress } from "./kubernetes/egress.js";
import { KubernetesRunner, runnerLabel } from "./kubernetes-runner.js";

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

describe("runnerLabel", () => {
  it("makes a label value of a host's name", () => {
    expect(runnerLabel("nightmill-server-7d9f-x2k")).toBe("nightmill-server-7d9f-x2k");
    expect(runnerLabel("My_Host.local")).toBe("my-host.local");
    expect(runnerLabel("x".repeat(80))).toHaveLength(63);
    expect(runnerLabel("--")).toBe("runner");
  });
});
