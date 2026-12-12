import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { ImageBuildSpec } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import { DockerRunner } from "./docker-runner.js";
import { buildContainer, imageConfig, imageKey, LABEL_PROJECT, limitBytes } from "./image-build.js";
import { DockerRunnerSettings } from "./options.js";

const image = `sha256:${"a".repeat(64)}`;
const spec: ImageBuildSpec = {
  buildId: "image-1",
  project: "shop",
  base: image,
  context: "file:runs/1/context.tar",
  contextId: "b".repeat(40),
  dockerfile: "Dockerfile",
  egress: ["registry.npmjs.org", "deb.debian.org"],
  isolation: "gvisor",
  limits: { cpus: 2, memoryMb: 1024, pids: 100, timeoutSeconds: 60 },
};

describe("image builds", () => {
  it("keeps the builder away from the host", () => {
    const container = buildContainer(
      spec,
      { runtime: "runsc", builderImage: image, tmpSizeMb: 64 },
      { network: "net", volume: "vol" },
      { env: { HTTPS_PROXY: "http://proxy" }, hosts: { "nightmill-egress": "172.30.0.2" } },
      ["PATH=/bin"],
    );
    expect(container.HostConfig).toMatchObject({
      Runtime: "runsc",
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Memory: 1024 * 1024 * 1024,
      PidsLimit: 100,
      NetworkMode: "net",
      ExtraHosts: ["nightmill-egress:172.30.0.2"],
    });
    expect(container.HostConfig.Mounts).toEqual([
      { Type: "volume", Source: "vol", Target: "/work", VolumeOptions: { NoCopy: true } },
    ]);
    expect(container.Env).toContain("PROXY_HOST=nightmill-egress:172.30.0.2");
    expect(container.Cmd).toEqual(["Dockerfile", "PATH=/bin"]);
  });

  it("recognizes the same image by everything that goes into it", () => {
    const key = imageKey(spec, image);
    expect(imageKey({ ...spec, buildId: "other", egress: spec.egress.toReversed() }, image)).toBe(
      key,
    );
    for (const change of [
      { contextId: "c".repeat(40) },
      { dockerfile: "Other" },
      { egress: [] },
      { project: "blog" },
    ]) {
      expect(imageKey({ ...spec, ...change }, image)).not.toBe(key);
    }
    expect(imageKey(spec, `sha256:${"b".repeat(64)}`)).not.toBe(key);
  });

  it("takes over the environment only, without the proxy", () => {
    const config = imageConfig(spec, image, "PATH=/bin\nA=b=c\nHTTPS_PROXY=x\nHOME=/x\nnonsense\n");
    expect(config.Env).toEqual(["PATH=/bin", "A=b=c"]);
    expect(config.Entrypoint).toBeNull();
    expect(config.Labels[LABEL_PROJECT]).toBe("shop");
  });

  it("limits the size", async () => {
    const stream = (size: number) => Readable.from([Buffer.alloc(size)]);
    expect(await buffer(stream(10).pipe(limitBytes(10, "it")))).toHaveLength(10);
    await expect(buffer(stream(11).pipe(limitBytes(10, "it")))).rejects.toThrow(/it is larger/);
  });

  it("is refused without a builder, or without a kernel of its own", () => {
    const runner = (settings: object) =>
      new DockerRunner(DockerRunnerSettings.parse({ helperImage: image, ...settings }), {
        bundles: new DirectoryBundleStore("/nonexistent"),
      });
    const local = { ...spec, egress: [] };
    expect(runner({ builderImage: image }).checkBuild(local)).toEqual([]);
    expect(runner({ builderImage: image }).checkBuild(spec)).toEqual([
      "egress: this runner has no egress proxy configured",
    ]);
    expect(runner({}).checkBuild(local).join()).toMatch(/builds no images/);
    const insecure = {
      builderImage: image,
      allowInsecure: true,
      runtimes: { "container-insecure": "runc" },
    };
    expect(
      runner(insecure)
        .checkBuild({ ...local, isolation: "container-insecure" })
        .join(),
    ).toMatch(/separate kernel/);
  });
});
