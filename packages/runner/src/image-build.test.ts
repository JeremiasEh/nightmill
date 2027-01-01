import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { ImageBuildSpec } from "@nightmill/sdk";
import { newSealingKey, registryLoginSeal, SealingKey, sealSecret } from "@nightmill/sdk/sealed";
import { describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import type { DockerClient } from "./docker/client.js";
import { DockerRunner } from "./docker-runner.js";
import {
  buildContainer,
  imageConfig,
  imageKey,
  LABEL_BASE,
  LABEL_IMAGE,
  LABEL_PROJECT,
  limitBytes,
} from "./image-build.js";
import { DockerRunnerSettings } from "./options.js";
import { RegistryLogins } from "./registry-logins.js";

const image = `sha256:${"a".repeat(64)}`;
const spec: ImageBuildSpec = {
  buildId: "image-1",
  project: "shop",
  base: image,
  context: "file:runs/1/context.tar",
  contextId: "b".repeat(40),
  dockerfile: "Dockerfile",
  egress: ["registry.npmjs.org", "deb.debian.org"],
  about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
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

describe("image builds and the disk", () => {
  /** A Docker that lets a build get as far as its volume, and no further. */
  function setUp(free: number) {
    const images = new Map([
      [image, {}],
      ["current", { [LABEL_BASE]: image }],
      ["orphan", { [LABEL_BASE]: "sha256:gone" }],
    ]);
    let building = 0;
    let most = 0;
    let builds = 0;
    const docker = {
      inspectImage: async () => ({ Id: image, Size: 1e9, Config: {} }),
      hasImage: async (id: string) => images.has(id),
      listImages: async (label: string) =>
        label.startsWith(LABEL_IMAGE)
          ? []
          : [...images]
              .filter(([, labels]) => LABEL_BASE in labels)
              .map(([Id, Labels]) => ({ Id, Labels })),
      removeImage: async (id: string) => void images.delete(id),
      createVolume: async () => {
        builds++;
        most = Math.max(most, ++building);
        await new Promise((resolve) => setTimeout(resolve, 10));
        building--;
        throw new Error("stop here");
      },
    };
    const runner = new DockerRunner(
      { helperImage: image, builderImage: image },
      {
        bundles: {
          read: () => Promise.reject(new Error("unused")),
          write: () => Promise.reject(new Error("unused")),
          freeBytes: async () => free,
        },
        docker: docker as unknown as DockerClient,
        egress: {
          attach: async () => ({ env: {}, hosts: {} }),
          close: async () => [],
          detach: async () => {},
        },
      },
    );
    const build = async (buildId: string) => {
      const handle = await runner.buildImage({ ...spec, buildId, project: buildId });
      for await (const event of handle.events()) if (event.type === "end") return event.message;
      return undefined;
    };
    return { build, images, seen: () => ({ most, builds }) };
  }

  it("builds one image at a time, also after one failed, and removes those without a base", async () => {
    const { build, images, seen } = setUp(5e9);
    const ends = await Promise.all([build("shop"), build("blog"), build("wiki")]);
    expect(ends).toEqual(["stop here", "stop here", "stop here"]);
    expect(seen()).toEqual({ most: 1, builds: 3 });
    expect([...images.keys()]).toEqual([image, "current"]);
  });

  it("does not start without enough space", async () => {
    const { build, seen } = setUp(3.5e9);
    expect(await build("shop")).toContain("3.5 GB free, needs about 4.0 GB");
    expect(seen().builds).toBe(0);
  });
});

describe("an agent image from a registry", () => {
  const named = `registry.example.com/agents/aider@sha256:${"c".repeat(64)}`;

  it("is pulled once, by its digest, before the project's image is built on it", async () => {
    const pulled: string[] = [];
    const docker = {
      hasImage: async (id: string) => pulled.includes(id),
      pullImage: async (reference: string) => void pulled.push(reference),
      inspectImage: async () => {
        throw new Error("stop here");
      },
    };
    const runner = new DockerRunner(
      { helperImage: image, builderImage: image },
      {
        bundles: {
          read: () => Promise.reject(new Error("unused")),
          write: () => Promise.reject(new Error("unused")),
          freeBytes: async () => 1e12,
        },
        docker: docker as unknown as DockerClient,
        egress: {
          attach: async () => ({ env: {}, hosts: {} }),
          close: async () => [],
          detach: async () => {},
        },
      },
    );
    const lines: string[] = [];
    for (const buildId of ["image-1", "image-2"]) {
      const handle = await runner.buildImage({ ...spec, buildId, base: named });
      for await (const event of handle.events()) {
        if (event.type === "output") lines.push(event.line);
      }
    }
    expect(pulled).toEqual([named]);
    expect(lines).toEqual([`nightmill: pulling ${named}`]);
  });

  it("is pulled with the registry's login, which only the runner can open", async () => {
    const { privateKey, publicKey } = await newSealingKey();
    const logins = new RegistryLogins(await SealingKey.fromPem(privateKey));
    const login = {
      registry: "registry.example.com",
      username: "robot",
      password: await sealSecret(
        publicKey,
        registryLoginSeal("registry.example.com", "robot"),
        "s3cret-token",
      ),
    };
    const auths: (string | undefined)[] = [];
    const docker = {
      hasImage: async () => false,
      pullImage: async (_reference: string, auth?: string) => void auths.push(auth),
      inspectImage: async () => {
        throw new Error("stop here");
      },
    };
    const runner = new DockerRunner(
      { helperImage: image, builderImage: image },
      {
        bundles: {
          read: () => Promise.reject(new Error("unused")),
          write: () => Promise.reject(new Error("unused")),
          freeBytes: async () => 1e12,
        },
        docker: docker as unknown as DockerClient,
        logins,
        egress: {
          attach: async () => ({ env: {}, hosts: {} }),
          close: async () => [],
          detach: async () => {},
        },
      },
    );
    expect(runner.sealingKey).toBe(publicKey);
    const lines: string[] = [];
    const handle = await runner.buildImage({ ...spec, base: named, registryLogin: login });
    for await (const event of handle.events()) {
      if (event.type === "output" || event.type === "end") lines.push(JSON.stringify(event));
    }
    expect(JSON.parse(Buffer.from(auths[0] ?? "", "base64url").toString())).toEqual({
      username: "robot",
      password: "s3cret-token",
      serveraddress: "registry.example.com",
    });
    // What the run's log shows names the user, never the token.
    expect(lines.join("\n")).toContain(`pulling ${named} as robot`);
    expect(lines.join("\n")).not.toContain("s3cret-token");

    // Sealed for another user: it does not open, and nothing is pulled.
    auths.length = 0;
    const other = await runner.buildImage({
      ...spec,
      buildId: "image-3",
      base: named,
      registryLogin: { ...login, username: "someone-else" },
    });
    const ends: string[] = [];
    for await (const event of other.events()) {
      if (event.type === "end") ends.push(event.message ?? "");
    }
    expect(auths).toEqual([]);
    expect(ends[0]).toMatch(/cannot be opened/);
  });
});
