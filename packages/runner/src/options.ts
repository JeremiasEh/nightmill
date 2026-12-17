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

/** An image a cluster can pull: from a registry, pinned by digest. */
const REGISTRY_IMAGE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Settings of the Kubernetes runner, from configuration. */
export const KubernetesRunnerSettings = z.strictObject({
  /** The API server; by default the cluster's own, as seen from a pod. */
  server: z.url({ protocol: /^https$/ }).optional(),
  caFile: z.string().min(1).default(`${SERVICE_ACCOUNT}/ca.crt`),
  /** Read for each request: projected tokens are renewed. */
  tokenFile: z.string().min(1).default(`${SERVICE_ACCOUNT}/token`),
  /** The namespace of the run pods, for them alone. */
  namespace: z.string().regex(DNS_LABEL).default("nightmill-runs"),
  /** Must differ between nightmill instances that share the namespace: each cleans up after itself. */
  instance: z.string().regex(DNS_LABEL).default("nightmill"),
  /** RuntimeClass per isolation. Only listed isolations are offered. */
  runtimeClasses: z
    .partialRecord(z.enum(["gvisor", "microvm"]), z.string().regex(DNS_LABEL))
    .default({ gvisor: "gvisor" }),
  /** The git helper image (`images/git-helper`), from a registry, pinned by digest. */
  helperImage: z.string().regex(REGISTRY_IMAGE, "an image from a registry, pinned by digest"),
  imagePullSecrets: z.array(z.string().regex(DNS_LABEL)).default([]),
  /** Where run pods may go, such as nodes with gVisor. */
  nodeSelector: z.record(z.string(), z.string()).default({}),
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
  home: z
    .string()
    .regex(/^\/[A-Za-z0-9._/-]*[^/]$/, "an absolute path")
    .refine((path) => !path.split("/").includes(".."), "without `..`")
    .default("/home/nightmill"),
  tmpSizeMb: z.int().positive().default(256),
  workspaceSizeMb: z
    .int()
    .positive()
    .default(10 * 1024),
  homeSizeMb: z.int().positive().default(1024),
  /** CPU and memory of the git helpers; the agent's come from the run. */
  helperCpus: z.number().positive().default(1),
  helperMemoryMb: z.int().positive().default(1024),
  /** Until the pod runs: scheduling and pulling images. */
  startTimeoutSeconds: z.int().positive().default(600),
  helperTimeoutSeconds: z.int().positive().default(300),
  maxLineLength: z
    .int()
    .positive()
    .default(64 * 1024),
  maxBundleBytes: z
    .int()
    .positive()
    .default(512 * 1024 * 1024),
  /**
   * Refuses to start unless a network policy in the namespace denies all
   * traffic of every pod, so that runs reach nothing but the egress proxy.
   */
  requireNetworkPolicy: z.boolean().default(true),
});

export type KubernetesRunnerSettings = z.output<typeof KubernetesRunnerSettings>;
export type KubernetesRunnerSettingsInput = z.input<typeof KubernetesRunnerSettings>;
