import { EGRESS_PORT, PROVIDER_NAME } from "@nightmill/sdk";
import { z } from "zod";

const McpServerConfig = z.strictObject({
  /** Its address for the transport "Streamable HTTP". */
  url: z.url({ protocol: /^https?$/ }).refine((text) => {
    const { username, password, hash } = new URL(text);
    return username === "" && password === "" && hash === "";
  }, "must not contain a login or fragment"),
  /**
   * How to log in, with the secret `mcp_<name>_token`: as `Authorization:
   * Bearer`, or in the header with this name.
   */
  credential: z
    .union([
      z.enum(["none", "bearer"]),
      z.strictObject({ header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]*$/) }),
    ])
    .default("none"),
  /** The tools runs may call. `*` stands for anything: `get_*`. */
  tools: z.array(z.string().regex(/^[\w./*-]+$/)).min(1),
  allowHttp: z.boolean().default(false),
});

const PackageRegistryConfig = z.strictObject({
  /** Its address, such as `https://npm.example.com/` or `https://acme.jfrog.io/artifactory/api/pypi/pypi/simple`. */
  url: z.url({ protocol: /^https?$/ }).refine((text) => {
    const { username, password, hash, search } = new URL(text);
    return username === "" && password === "" && hash === "" && search === "";
  }, "must not contain a login, query or fragment"),
  /**
   * How to log in, with the secret `registry_<name>_token`: `bearer` sends
   * `Authorization: Bearer <token>`, `basic` takes `user:password` from it,
   * or the header with this name gets it as it is.
   */
  credential: z
    .union([
      z.enum(["none", "bearer", "basic"]),
      z.strictObject({ header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]*$/) }),
    ])
    .default("bearer"),
  allowHttp: z.boolean().default(false),
});

/** The egress proxy's config file. */
export const EgressConfig = z
  .strictObject({
    /** Port for runs. They reach it as `nightmill-egress:3128`, so change it only with care. */
    port: z.number().int().min(1).max(65535).default(EGRESS_PORT),
    /** Unix socket of the admin API, in a volume shared with the runner only; `null` for none. */
    adminSocket: z.string().min(1).nullable().default("/run/nightmill-egress/admin.sock"),
    /** A TCP port for the admin API too, where the runner is elsewhere, as in Kubernetes. */
    adminPort: z.number().int().min(1).max(65535).optional(),
    /** How a connection is matched to its run: `local` (Docker) or `source` (Kubernetes). */
    identifyBy: z.enum(["local", "source"]).default("local"),
    /** File with the admin token, shared with the runner. */
    tokenFile: z.string().min(1).default("/run/secrets/egress_token"),
    /** Directory with the model credentials, as `<provider>_<name>` files. */
    secretsDirectory: z.string().min(1).default("/run/secrets"),
    /**
     * The private key that credentials entered in the web interface are sealed
     * for (P-256, PKCS#8 PEM). Without the file, they can only be files.
     */
    sealingKeyFile: z.string().min(1).default("/run/secrets/sealing_key"),
    /** Where the proxy keeps what it must not lose, such as sealed credentials. */
    stateDirectory: z.string().min(1).default("/var/lib/nightmill-egress"),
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
    /**
     * Which model providers an administrator may set up in nightmill's web
     * interface: `all`, `known` (no model of your own, so no address an admin
     * chooses), or `none` (only those of this file).
     */
    webProviders: z.enum(["all", "known", "none"]).default("all"),
    /**
     * Whether nightmill's web interface may set up private package registries
     * besides those of `registries`, at addresses an admin chooses (never the
     * proxy's own host, link-local or metadata addresses).
     */
    webRegistries: z.boolean().default(true),
    /**
     * Model providers by the name models have in `factory.yaml`, and their
     * settings. `plugin` says which plugin serves one, if not that of its name:
     * built in are `anthropic`, `openai`, for any OpenAI-compatible API,
     * `bedrock` and `vertex`.
     */
    models: z
      .record(z.string().regex(PROVIDER_NAME), z.record(z.string(), z.unknown()))
      .default({}),
    /** Remote MCP servers by name. A project may use those `nightmill.yaml` gives it. */
    mcp: z.record(z.string().regex(PROVIDER_NAME), McpServerConfig).default({}),
    /**
     * Private package registries by name, which runs read through the proxy
     * with its credential. A project may use those `nightmill.yaml` gives it.
     */
    registries: z.record(z.string().regex(PROVIDER_NAME), PackageRegistryConfig).default({}),
    /** File with Cedar policies. Default: `/etc/nightmill/policies.cedar`, if there is one. */
    policies: z.string().min(1).optional(),
  })
  .superRefine((config, context) => {
    for (const [name, { url, allowHttp }] of Object.entries(config.mcp)) {
      if (url.startsWith("http:") && !allowHttp) {
        context.addIssue({
          code: "custom",
          path: ["mcp", name, "url"],
          message: "use https, or set `allowHttp: true` for a server in the same Docker network",
        });
      }
    }
    for (const [name, { url, allowHttp }] of Object.entries(config.registries)) {
      if (url.startsWith("http:") && !allowHttp) {
        context.addIssue({
          code: "custom",
          path: ["registries", name, "url"],
          message: "use https, or set `allowHttp: true` for a registry in the same Docker network",
        });
      }
    }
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
