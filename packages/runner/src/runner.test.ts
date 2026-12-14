import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRejectedError, type RunSpec } from "@nightmill/sdk";
import { afterAll, describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import {
  agentContainer,
  type ContainerSettings,
  collectContainer,
  networkBody,
  overlaps,
  prepareContainer,
} from "./containers.js";
import { DockerRunner } from "./docker-runner.js";
import type { EgressGateway } from "./egress.js";
import { DockerRunnerSettings } from "./options.js";

const digest = `sha256:${"ab".repeat(32)}`;

const spec: RunSpec = {
  runId: "run-1",
  image: `agent@${digest}`,
  command: ["claude", "-p", "do it"],
  env: { MODE: "test" },
  files: [{ path: "/home/nightmill/.claude/settings.json", content: "{}" }],
  workspace: { bundle: "file:runs/run-1/input.bundle", branch: "nightmill/t-1", path: "/work" },
  egress: [],
  models: [],
  mcp: [],
  about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
  isolation: "gvisor",
  limits: { cpus: 2, memoryMb: 1024, pids: 256, timeoutSeconds: 60 },
};

const settings: ContainerSettings = {
  runtime: "runsc",
  helperImage: `helper@${digest}`,
  uid: 1000,
  gid: 1000,
  home: "/home/nightmill",
  tmpSizeMb: 64,
};

describe("containers", () => {
  const containers = {
    prepare: prepareContainer(spec, settings),
    agent: agentContainer(spec, settings, {
      env: { HTTPS_PROXY: "http://nightmill-egress:3128" },
      hosts: { "nightmill-egress": "172.30.0.2" },
    }),
    collect: collectContainer(spec, settings),
  };

  it.each(Object.entries(containers))("hardens the %s container", (_, container) => {
    expect(container.User).toBe("1000:1000");
    expect(container.HostConfig).toMatchObject({
      Runtime: "runsc",
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      NanoCpus: 2_000_000_000,
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      PidsLimit: 256,
      IpcMode: "private",
      PublishAllPorts: false,
    });
    // Only named volumes of this run: no bind mounts of the host.
    for (const mount of container.HostConfig.Mounts) {
      expect(mount.Type).toBe("volume");
      expect(mount.Source).toMatch(/^nightmill-run-1-(repo|home|transfer)$/);
    }
    expect(container.HostConfig).not.toHaveProperty("Binds");
    expect(container.HostConfig).not.toHaveProperty("PortBindings");
  });

  it("keeps helpers off the network and the agent on its own internal network", () => {
    expect(containers.prepare.HostConfig.NetworkMode).toBe("none");
    expect(containers.collect.HostConfig.NetworkMode).toBe("none");
    expect(containers.agent.HostConfig.NetworkMode).toBe("nightmill-run-1");
    expect(networkBody("run-1")).toMatchObject({ Name: "nightmill-run-1", Internal: true });
  });

  it("passes the branch to helper scripts as an argument, never inside the script", () => {
    expect(containers.prepare.Entrypoint.join(" ")).not.toContain("nightmill/t-1");
    expect(containers.prepare.Cmd).toEqual(["nightmill/t-1"]);
    expect(containers.collect.Cmd).toEqual(["nightmill/t-1", "run-1"]);
  });

  it("does not let helpers read git config from the repository's surroundings", () => {
    for (const helper of [containers.prepare, containers.collect]) {
      expect(helper.Env).toEqual(expect.arrayContaining(["HOME=/tmp", "GIT_CONFIG_NOSYSTEM=1"]));
    }
    expect(containers.collect.Entrypoint.join(" ")).toContain("core.hooksPath=/dev/null");
  });

  it("gives the agent its workspace, home and proxy settings", () => {
    expect(containers.agent.Env).toEqual([
      "MODE=test",
      "HTTPS_PROXY=http://nightmill-egress:3128",
      "HOME=/home/nightmill",
    ]);
    // Runs have no DNS: the proxy's name comes from /etc/hosts.
    expect(containers.agent.HostConfig.ExtraHosts).toEqual(["nightmill-egress:172.30.0.2"]);
    expect(containers.agent.WorkingDir).toBe("/work");
    expect(containers.agent.HostConfig.Mounts.map((mount) => mount.Target)).toEqual([
      "/work",
      "/home/nightmill",
    ]);
    // The agent image must not seed the volumes.
    expect(containers.agent.HostConfig.Mounts.every((mount) => mount.VolumeOptions.NoCopy)).toBe(
      true,
    );
  });

  it("detects overlapping paths", () => {
    expect(overlaps("/home/nightmill", "/home/nightmill/work")).toBe(true);
    expect(overlaps("/home/nightmill/", "/home/nightmill")).toBe(true);
    expect(overlaps("/home/nightmill", "/home/nightmill2")).toBe(false);
  });
});

describe("DockerRunnerSettings", () => {
  it("requires a pinned helper image and a non-root user", () => {
    const result = DockerRunnerSettings.safeParse({ helperImage: "helper:latest", uid: 0 });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "helperImage",
      "uid",
    ]);
  });

  it("offers a plain container only when insecure mode is on", () => {
    const runtimes = { "container-insecure": "runc" };
    expect(DockerRunnerSettings.safeParse({ helperImage: digest, runtimes }).success).toBe(false);
    expect(
      DockerRunnerSettings.safeParse({ helperImage: digest, runtimes, allowInsecure: true })
        .success,
    ).toBe(true);
  });
});

describe("DockerRunner checks", () => {
  const bundles = new DirectoryBundleStore("/nonexistent");
  const runner = new DockerRunner({ helperImage: digest }, { bundles });

  it("accepts a valid spec", () => {
    expect(runner.check(spec)).toEqual([]);
    expect(runner.isolations).toEqual(["gvisor"]);
  });

  it("rejects what only the runner may set or cannot provide", async () => {
    const bad: RunSpec = {
      ...spec,
      isolation: "microvm",
      env: { https_proxy: "http://evil", HOME: "/" },
      workspace: { ...spec.workspace, path: "/home/nightmill/work" },
      files: [{ path: "/etc/passwd", content: "" }],
      egress: ["example.com"],
      models: ["anthropic"],
    };
    expect(runner.check(bad)).toEqual([
      "isolation: `microvm` is not offered by this runner",
      "env.https_proxy: set by the runner",
      "env.HOME: set by the runner",
      "egress: this runner has no egress proxy configured",
      "models: this runner has no egress proxy configured",
      "workspace.path: must not overlap the home directory /home/nightmill",
      "files[0].path: must be inside /home/nightmill",
    ]);
    await expect(runner.start(bad)).rejects.toBeInstanceOf(RunRejectedError);
  });

  it("enforces the sdk rules too", () => {
    expect(runner.check({ ...spec, image: "agent:latest" })).toEqual([
      "image: pin the image by digest: `name@sha256:<digest>` or `sha256:<image id>`",
    ]);
  });

  it("lets runs ask for egress when a gateway is configured", () => {
    const gateway: EgressGateway = {
      attach: async () => ({ env: {}, hosts: {} }),
      close: async () => [],
      detach: async () => {},
    };
    const withEgress = new DockerRunner({ helperImage: digest }, { bundles, egress: gateway });
    expect(withEgress.check({ ...spec, egress: ["example.com"], models: ["anthropic"] })).toEqual(
      [],
    );
  });
});

describe("DirectoryBundleStore", () => {
  const root = mkdtempSync(join(tmpdir(), "nightmill-bundles-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const store = new DirectoryBundleStore(root);

  it("keeps a run's input next to its result, and removes both", async () => {
    const input = await store.writeInput("run-2", Buffer.from("in"));
    expect(input).toBe("file:runs/run-2/input.bundle");
    expect((await store.read(input)).toString()).toBe("in");
    await store.write("run-2", Buffer.from("out"));
    await store.remove("run-2");
    await expect(store.read(input)).rejects.toThrow(/ENOENT/);
    await expect(store.writeInput("../x", Buffer.from(""))).rejects.toThrow(/bad run id/);
    await expect(store.remove("..")).rejects.toThrow(/bad run id/);
  });

  it("writes and reads bundles inside its directory", async () => {
    const location = await store.write("run-1", Buffer.from("bundle"));
    expect(location).toBe("file:runs/run-1/result.bundle");
    expect((await store.read(location)).toString()).toBe("bundle");
  });

  it("refuses locations outside its directory", async () => {
    for (const location of [
      "file:../outside.bundle",
      "file:/etc/passwd",
      "s3://bucket/x",
      "file:",
    ]) {
      await expect(store.read(location), location).rejects.toThrow(/bundle (location|directory)/);
    }
  });
});
