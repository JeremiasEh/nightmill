import type { RunSpec } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { KubernetesRunnerSettings } from "../options.js";
import { networkCheckPod, type PodSettings, podName, runPod } from "./pods.js";

const digest = `sha256:${"ab".repeat(32)}`;

const spec: RunSpec = {
  runId: "Run_1.with-a-long-id-".repeat(5),
  image: `registry.example/agent@${digest}`,
  command: ["claude", "-p", "do it"],
  env: { MODE: "test" },
  files: [],
  workspace: { bundle: "file:runs/run-1/input.bundle", branch: "nightmill/t-1", path: "/work" },
  egress: [],
  models: [],
  mcp: [],
  about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
  isolation: "gvisor",
  limits: { cpus: 2, memoryMb: 1024, pids: 256, timeoutSeconds: 60 },
};

const defaults = KubernetesRunnerSettings.parse({
  helperImage: `registry.example/helper@${digest}`,
});
const settings: PodSettings = { ...defaults, runner: "server-0", runtimeClass: "gvisor" };
const egress = {
  env: { HTTPS_PROXY: "http://nightmill-egress:3128" },
  hosts: { "nightmill-egress": "10.96.0.10" },
};

describe("run pods", () => {
  const pod = runPod(spec, settings, egress);
  const containers = [...pod.spec.initContainers, ...pod.spec.containers];

  it("gives every run a valid name of its own", () => {
    const name = podName("nightmill", spec.runId);
    expect(name).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(podName("other", spec.runId)).not.toBe(name);
    expect(pod.metadata.annotations["io.nightmill.run"]).toBe(spec.runId);
  });

  it("notes what a run may reach through the egress, for a runner that follows it", () => {
    expect(pod.metadata.annotations["io.nightmill.egress-request"]).toBeUndefined();
    const reaching = runPod(
      { ...spec, egress: ["registry.npmjs.org"], models: ["anthropic"] },
      settings,
      egress,
    );
    expect(JSON.parse(reaching.metadata.annotations["io.nightmill.egress-request"] ?? "")).toEqual({
      hosts: ["registry.npmjs.org"],
      models: ["anthropic"],
      mcp: [],
      about: spec.about,
    });
    // Too much for Kubernetes: left out, and the run still starts.
    const huge = runPod(
      { ...spec, egress: Array.from({ length: 5000 }, (_, i) => `host-${i}.example.com`) },
      settings,
      egress,
    );
    expect(huge.metadata.annotations["io.nightmill.egress-request"]).toBeUndefined();
  });

  it("isolates the pod: runtime class, no token, no service links, no name service", () => {
    expect(pod.spec).toMatchObject({
      runtimeClassName: "gvisor",
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      hostAliases: [{ ip: "10.96.0.10", hostnames: ["nightmill-egress"] }],
      securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
    });
    expect(pod.spec).not.toHaveProperty("hostNetwork");
    expect(pod.spec).not.toHaveProperty("hostPID");
    expect(pod.spec.activeDeadlineSeconds).toBeGreaterThan(spec.limits.timeoutSeconds);
  });

  it.each(["prepare", "agent", "collect"])("hardens the %s container", (name) => {
    const container = containers.find((c) => c.name === name);
    expect(container?.securityContext).toEqual({
      runAsUser: 1000,
      runAsGroup: 1000,
      runAsNonRoot: true,
      privileged: false,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(container?.resources.limits).toHaveProperty("memory");
    expect(container?.resources.limits).toHaveProperty("cpu");
  });

  it("runs the agent with the run's limits, environment and workspace", () => {
    const agent = pod.spec.containers.find((c) => c.name === "agent");
    expect(agent).toMatchObject({
      image: spec.image,
      command: spec.command,
      workingDir: "/work",
      resources: {
        limits: { cpu: "2", memory: "1024Mi" },
        requests: { cpu: "2", memory: "1024Mi" },
      },
    });
    expect(agent?.env).toEqual([
      { name: "MODE", value: "test" },
      { name: "HTTPS_PROXY", value: "http://nightmill-egress:3128" },
      { name: "HOME", value: "/home/nightmill" },
    ]);
    expect(agent?.volumeMounts).toEqual([
      { name: "data", mountPath: "/work", subPath: "repo" },
      { name: "data", mountPath: "/home/nightmill", subPath: "home" },
      { name: "tmp", mountPath: "/tmp" },
    ]);
  });

  it("lets collect see the workspace only, and never the transfer volume", () => {
    const collect = pod.spec.containers.find((c) => c.name === "collect");
    expect(collect?.volumeMounts).toEqual([{ name: "data", mountPath: "/repo", subPath: "repo" }]);
    expect(collect?.env).toContainEqual({ name: "GIT_CONFIG_GLOBAL", value: "/dev/null" });
  });

  it("limits every volume", () => {
    for (const volume of pod.spec.volumes) expect(volume.emptyDir.sizeLimit).toMatch(/^\d+Mi$/);
    expect(pod.spec.volumes.find((v) => v.name === "tmp")?.emptyDir).toMatchObject({
      medium: "Memory",
    });
  });
});

describe("the network check", () => {
  it("runs like a run: same isolation and hardening, no token", () => {
    const pod = networkCheckPod("nightmill-network-check-1", settings);
    expect(pod.spec).toMatchObject({
      runtimeClassName: "gvisor",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: { runAsNonRoot: true },
    });
    expect(pod.spec.containers[0]?.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(pod.metadata.labels).toEqual({
      "io.nightmill.managed": "true",
      "io.nightmill.instance": "nightmill",
      "io.nightmill.runner": "server-0",
    });
  });
});
