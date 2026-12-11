import { definePlugin, type Runner, SDK_VERSION } from "@nightmill/sdk";
import { z } from "zod";
import { DirectoryBundleStore } from "./bundle-store.js";
import { DockerRunner } from "./docker-runner.js";
import { DockerRunnerSettings } from "./options.js";

const PluginSettings = DockerRunnerSettings.and(
  z.object({
    /** Directory with the git bundles, shared with the control plane. */
    bundleDirectory: z.string().min(1),
  }),
);

/** The `docker` runner: Docker with gVisor. */
export default definePlugin({
  manifest: {
    kind: "runner",
    name: "docker",
    sdkVersion: SDK_VERSION,
    description: "Runs in Docker containers with gVisor or another OCI runtime",
  },
  async create(settings, { logger }): Promise<Runner> {
    const { bundleDirectory, ...runner } = PluginSettings.parse(settings);
    const instance = new DockerRunner(runner, {
      bundles: new DirectoryBundleStore(bundleDirectory),
      logger,
    });
    await instance.verify();
    return instance;
  },
});
