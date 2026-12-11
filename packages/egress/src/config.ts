import { EGRESS_PORT, PROVIDER_NAME } from "@nightmill/sdk";
import { z } from "zod";

/** The egress proxy's config file. */
export const EgressConfig = z
  .strictObject({
    /** Port for runs. They reach it as `nightmill-egress:3128`, so change it only with care. */
    port: z.number().int().min(1).max(65535).default(EGRESS_PORT),
    /** Unix socket of the admin API, in a volume shared with the runner only. */
    adminSocket: z.string().min(1).default("/run/nightmill-egress/admin.sock"),
    /** File with the admin token, shared with the runner. */
    tokenFile: z.string().min(1).default("/run/secrets/egress_token"),
    /** Directory with the model credentials, as `<provider>_<name>` files. */
    secretsDirectory: z.string().min(1).default("/run/secrets"),
    /** Ports runs may open tunnels to. */
    ports: z.array(z.number().int().min(1).max(65535)).min(1).default([443]),
    idleTimeoutSeconds: z.number().int().positive().default(600),
    maxConnectionsPerRun: z.number().int().positive().default(64),
    /**
     * Allows subscription tokens (`credential: oauth`). Whether a subscription
     * may be used for automated runs depends on the provider's terms; the
     * operator decides.
     */
    allowSubscription: z.boolean().default(false),
    /** Model providers and their settings. Only `anthropic` is built in. */
    models: z
      .record(z.string().regex(PROVIDER_NAME), z.record(z.string(), z.unknown()))
      .default({}),
  })
  .superRefine((config, context) => {
    for (const [name, settings] of Object.entries(config.models)) {
      if (settings.credential === "oauth" && !config.allowSubscription) {
        context.addIssue({
          code: "custom",
          path: ["models", name, "credential"],
          message: "a subscription token needs `allowSubscription: true`",
        });
      }
    }
  });
export type EgressConfig = z.infer<typeof EgressConfig>;
