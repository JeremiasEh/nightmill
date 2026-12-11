import { z } from "zod";
import { DockerRunnerSettings } from "../options.js";
import { RunnerServiceSettings } from "./server.js";

/** The runner service's config file. */
export const RunnerServiceConfig = z.strictObject({
  /** Unix socket to listen on, in a volume shared with the control plane. */
  socket: z.string().min(1).default("/run/nightmill/runner.sock"),
  /** File with the shared token, such as a compose secret. */
  tokenFile: z.string().min(1).default("/run/secrets/runner_token"),
  /** Directory with the git bundles, shared with the control plane. */
  bundleDirectory: z.string().min(1),
  docker: DockerRunnerSettings,
  /** The egress proxy. Without it, runs that ask for egress or models are refused. */
  egress: z
    .strictObject({
      /** Name of the proxy's container. */
      container: z.string().min(1),
      adminSocket: z.string().min(1).default("/run/nightmill-egress/admin.sock"),
      tokenFile: z.string().min(1).default("/run/secrets/egress_token"),
    })
    .optional(),
  service: RunnerServiceSettings.prefault({}),
});
export type RunnerServiceConfig = z.infer<typeof RunnerServiceConfig>;
