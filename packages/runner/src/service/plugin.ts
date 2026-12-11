import { definePlugin, type Runner, SDK_VERSION } from "@nightmill/sdk";
import { z } from "zod";
import { RemoteRunner } from "./client.js";

const Settings = z.strictObject({
  /** Unix socket of the runner service. */
  socketPath: z.string().min(1).default("/run/nightmill/runner.sock"),
});

/**
 * The `remote` runner: runs on the runner service. The control plane uses
 * this one; the service token is the plugin secret `token`.
 */
export default definePlugin({
  manifest: {
    kind: "runner",
    name: "remote",
    sdkVersion: SDK_VERSION,
    description: "Runs on the nightmill runner service, over a unix socket",
  },
  async create(settings, { secret }): Promise<Runner> {
    const { socketPath } = Settings.parse(settings);
    return RemoteRunner.connect({ socketPath, token: await secret("token") });
  },
});
