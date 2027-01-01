import { z } from "zod";
import { DockerRunnerSettings, KubernetesRunnerSettings } from "../options.js";
import { RunnerServiceSettings } from "./server.js";

/** The egress proxy beside Docker: it joins each run's network. */
const DockerEgress = z.strictObject({
  /** Name of the proxy's container. */
  container: z.string().min(1),
  adminSocket: z.string().min(1).default("/run/nightmill-egress/admin.sock"),
  tokenFile: z.string().min(1).default("/run/secrets/egress_token"),
});

/** The egress proxy in a cluster: run pods reach it through a Service. */
const ClusterEgress = z.strictObject({
  /** The proxy's admin API (`adminPort`), for the runner only. */
  admin: z.strictObject({
    host: z.string().min(1),
    port: z.int().min(1).max(65535),
  }),
  /** The proxy's name for run pods, such as its Service; resolved by the runner. */
  proxyHost: z.string().min(1),
  /**
   * A name for every replica of the proxy, such as a headless Service: each run
   * is registered with each of them.
   */
  replicas: z.string().min(1).optional(),
  tokenFile: z.string().min(1).default("/run/secrets/egress_token"),
});

/** The runner service's config file: runs on Docker or on Kubernetes. */
export const RunnerServiceConfig = z
  .strictObject({
    /** Unix socket to listen on, in a volume shared with the control plane. */
    socket: z.string().min(1).default("/run/nightmill/runner.sock"),
    /** File with the shared token, such as a compose secret. */
    tokenFile: z.string().min(1).default("/run/secrets/runner_token"),
    /**
     * The key registry logins are sealed for, made by `setup.sh` or the Helm
     * chart. Without the file, the runner takes no logins.
     */
    sealingKeyFile: z.string().min(1).default("/run/secrets/sealing_key"),
    /** Directory with the git bundles, shared with the control plane. */
    bundleDirectory: z.string().min(1),
    docker: DockerRunnerSettings.optional(),
    kubernetes: KubernetesRunnerSettings.optional(),
    /** The egress proxy. Without it, runs that ask for egress or models are refused. */
    egress: z.union([DockerEgress, ClusterEgress]).optional(),
    service: RunnerServiceSettings.prefault({}),
  })
  .superRefine((config, context) => {
    if ((config.docker === undefined) === (config.kubernetes === undefined)) {
      context.addIssue({ code: "custom", message: "set either `docker` or `kubernetes`" });
    }
    if (config.egress === undefined) return;
    const cluster = "admin" in config.egress;
    if (config.kubernetes !== undefined && !cluster) {
      context.addIssue({
        code: "custom",
        path: ["egress"],
        message: "with `kubernetes`, give the proxy's `admin` address and `proxyHost`",
      });
    }
    if (config.docker !== undefined && cluster) {
      context.addIssue({
        code: "custom",
        path: ["egress"],
        message: "with `docker`, give the proxy's `container` and `adminSocket`",
      });
    }
  });
export type RunnerServiceConfig = z.infer<typeof RunnerServiceConfig>;
