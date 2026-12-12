/**
 * Builds a project's sandbox image from its Dockerfile. `docker build` would
 * run the Dockerfile's commands on the host's kernel with open network, so it
 * is not used: buildah builds the image inside a gVisor sandbox without any
 * access to Docker. What comes out is a plain file system, which Docker takes
 * in as a new image without a name.
 *
 * The builder is root in its sandbox with the capabilities that buildah and
 * package managers need. They count inside gVisor's own kernel only, which is
 * why a build refuses to run without such a kernel.
 */
import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import type { ImageBuildSpec } from "@nightmill/sdk";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_RUN, labels } from "./containers.js";
import { type EgressAttachment, isReservedEnv } from "./egress.js";

/** Identifies an image by everything that went into it. */
export const LABEL_IMAGE = "io.nightmill.image";
export const LABEL_PROJECT = "io.nightmill.project";
export const LABEL_BASE = "io.nightmill.base";

/** Change it when the same input would give another image. */
const BUILDER_VERSION = 1;

export const BUILD_PATHS = { work: "/work", result: "/work/result/.", env: "/work/env" };

const CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "NET_BIND_SERVICE",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_ADMIN",
  "SYS_CHROOT",
];

/**
 * `$1` is the Dockerfile, the rest is the base image's environment. The base
 * arrives as a file system in `/work/base`, the context in `/work/context`.
 */
const BUILD_SCRIPT = `set -eu
cd /work
dockerfile=$1; shift
mkdir home tmp
export HOME=/work/home TMPDIR=/work/tmp BUILDAH_ISOLATION=chroot
b() { buildah --storage-driver vfs --root /work/store --runroot /work/run "$@"; }
echo "preparing the agent's image"
container=$(b from scratch)
root=$(b mount "$container")
rm -rf "$root"
mv base "$root"
for variable in "$@"; do b config --env "$variable" "$container"; done
b commit --quiet --disable-compression --rm "$container" localhost/nightmill-agent > /dev/null
b build --pull=never --layers=false --network=host \${PROXY_HOST:+--add-host "$PROXY_HOST"} \\
  --ulimit nofile=65536:65536 \\
  --build-arg NIGHTMILL_AGENT=localhost/nightmill-agent \\
  --file "context/$dockerfile" --tag localhost/result context
container=$(b from --pull=never localhost/result)
root=$(b mount "$container")
b inspect --type image --format '{{range .OCIv1.Config.Env}}{{println .}}{{end}}' localhost/result > env
mv "$root" result`;

export interface BuildSettings {
  runtime: string;
  builderImage: string;
  tmpSizeMb: number;
}

const MIB = 1024 * 1024;

export function buildContainer(
  spec: ImageBuildSpec,
  settings: BuildSettings,
  names: { network: string; volume: string },
  egress: EgressAttachment,
  baseEnv: readonly string[],
) {
  // Commands in the build see an /etc/hosts of their own; buildah adds this entry to it.
  const proxy = Object.entries(egress.hosts).map(([name, address]) => `${name}:${address}`);
  const env = {
    ...egress.env,
    ...(proxy[0] === undefined ? {} : { PROXY_HOST: proxy[0] }),
  };
  const tmpfs = `rw,nosuid,nodev,size=${settings.tmpSizeMb}m`;
  return {
    Image: settings.builderImage,
    User: "0:0",
    Hostname: "sandbox",
    Labels: labels(spec.buildId),
    AttachStdin: false,
    OpenStdin: false,
    Tty: false,
    Entrypoint: ["/bin/sh", "-c", BUILD_SCRIPT, "build"],
    Cmd: [spec.dockerfile, ...baseEnv],
    Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
    WorkingDir: "/",
    HostConfig: {
      Runtime: settings.runtime,
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      CapAdd: CAPABILITIES,
      SecurityOpt: ["no-new-privileges:true"],
      NanoCpus: Math.round(spec.limits.cpus * 1e9),
      Memory: spec.limits.memoryMb * MIB,
      MemorySwap: spec.limits.memoryMb * MIB,
      PidsLimit: spec.limits.pids,
      Ulimits: [{ Name: "nofile", Soft: 65536, Hard: 65536 }],
      Tmpfs: { "/tmp": `${tmpfs},mode=1777`, "/var/tmp": `${tmpfs},mode=1777`, "/run": tmpfs },
      Mounts: [
        {
          Type: "volume",
          Source: names.volume,
          Target: BUILD_PATHS.work,
          VolumeOptions: { NoCopy: true },
        },
      ],
      NetworkMode: names.network,
      ExtraHosts: proxy,
      IpcMode: "private",
      PublishAllPorts: false,
      RestartPolicy: { Name: "no" },
      AutoRemove: false,
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
    },
  };
}

/** The same for two builds exactly if they would give the same image. */
export function imageKey(spec: ImageBuildSpec, baseId: string): string {
  const input = [
    BUILDER_VERSION,
    spec.project,
    baseId,
    spec.contextId,
    spec.dockerfile,
    // What a build may reach decides what it can install.
    [...new Set(spec.egress)].sort(),
  ];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** The finished image's configuration: its environment and where it comes from, nothing else. */
export function imageConfig(spec: ImageBuildSpec, baseId: string, env: string) {
  return {
    Env: env.split("\n").filter((line) => {
      const [name] = line.split("=", 1) as [string];
      return /^[A-Za-z_][A-Za-z0-9_]*=/.test(line) && !isReservedEnv(name);
    }),
    Cmd: null,
    Entrypoint: null,
    Labels: {
      [LABEL_IMAGE]: imageKey(spec, baseId),
      [LABEL_PROJECT]: spec.project,
      [LABEL_BASE]: baseId,
      // Labels of the container the image is made of; an image belongs to no run.
      [LABEL_INSTANCE]: "",
      [LABEL_MANAGED]: "",
      [LABEL_RUN]: "",
    },
  };
}

/** Passes a stream on, up to a size. */
export function limitBytes(maxBytes: number, what: string): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) callback(new Error(`${what} is larger than ${maxBytes} bytes`));
      else callback(null, chunk);
    },
  });
}
