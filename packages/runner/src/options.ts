import { ISOLATIONS } from "@nightmill/sdk";
import { z } from "zod";

const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;

/** Settings of the Docker runner, from configuration. */
export const DockerRunnerSettings = z
  .strictObject({
    socketPath: z.string().min(1).default("/var/run/docker.sock"),
    /** Must differ between nightmill instances on one Docker host: each cleans up after itself. */
    instance: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
      .default("nightmill"),
    /**
     * OCI runtime per isolation. Only listed isolations are offered. Docker
     * must know the runtime (`docker info`).
     */
    runtimes: z
      .partialRecord(z.enum(ISOLATIONS), z.string().regex(/^[A-Za-z0-9._-]+$/))
      .default({ gvisor: "runsc" }),
    /** Allows `container-insecure`. Only for development. */
    allowInsecure: z.boolean().default(false),
    /** The git helper image (`images/git-helper`), pinned by digest. */
    helperImage: z.string().regex(PINNED_IMAGE, "pin the image by digest"),
    /** The image builder (`images/image-builder`), pinned by digest. Without it, no images are built. */
    builderImage: z.string().regex(PINNED_IMAGE, "pin the image by digest").optional(),
    /** Largest file system of an image that is built. */
    maxImageBytes: z
      .int()
      .positive()
      .default(10 * 1024 * 1024 * 1024),
    uid: z
      .int()
      .min(1, "runs must not use root")
      .max(2 ** 31 - 1)
      .default(1000),
    gid: z
      .int()
      .min(1, "runs must not use the root group")
      .max(2 ** 31 - 1)
      .default(1000),
    /** Home directory of the run user in the agent container; files of a run go here. */
    home: z
      .string()
      .regex(/^\/[A-Za-z0-9._/-]*[^/]$/, "an absolute path")
      .refine((path) => !path.split("/").includes(".."), "without `..`")
      .default("/home/nightmill"),
    tmpSizeMb: z.int().positive().default(256),
    helperTimeoutSeconds: z.int().positive().default(300),
    /** Longer output lines are cut. */
    maxLineLength: z
      .int()
      .positive()
      .default(64 * 1024),
    maxBundleBytes: z
      .int()
      .positive()
      .default(512 * 1024 * 1024),
  })
  .superRefine((settings, context) => {
    if (settings.runtimes["container-insecure"] !== undefined && !settings.allowInsecure) {
      context.addIssue({
        code: "custom",
        path: ["runtimes", "container-insecure"],
        message: "needs `allowInsecure: true`",
      });
    }
  });

export type DockerRunnerSettings = z.output<typeof DockerRunnerSettings>;
export type DockerRunnerSettingsInput = z.input<typeof DockerRunnerSettings>;
