/**
 * The egress proxy's admin API, on a unix socket shared with the runner only.
 *
 * | Method | Path             | Does                                         |
 * |--------|------------------|----------------------------------------------|
 * | GET    | /v1/health       | Model providers and MCP servers it knows     |
 * | PUT    | /v1/providers/:n | Sets up a model provider (web interface)     |
 * | DELETE | /v1/providers/:n | Removes one set up that way                  |
 * | PUT    | /v1/registries/:n | Sets up a package registry (web interface)  |
 * | DELETE | /v1/registries/:n | Removes one set up that way                 |
 * | PUT    | /v1/runs/:runId  | Registers a run (body: `RunRegistration`)    |
 * | DELETE | /v1/runs/:runId  | Unregisters it, closes its connections       |
 *
 * Every request carries `Authorization: Bearer <token>`.
 */
import { isIP } from "node:net";
import { isEgressHost, MODEL_PATTERN, PROVIDER_NAME } from "@nightmill/sdk";
import { z } from "zod";

export const ADMIN_PREFIX = "/v1";

const label = z.string().max(300);

export const RunRegistrationSchema = z.strictObject({
  /** The proxy's address on the run's network; with `identifyBy: source`, the run's own. */
  address: z.string().refine((value) => isIP(value) !== 0, "must be an IP address"),
  hosts: z.array(z.string().refine(isEgressHost, "must be a hostname or `*.` and a hostname")),
  models: z.array(z.string().regex(PROVIDER_NAME)),
  mcp: z.array(z.string().regex(PROVIDER_NAME)),
  /** Private package registries it may read; left out by runners before 0.9. */
  registries: z.array(z.string().regex(PROVIDER_NAME)).max(50).optional(),
  /** The models it may call: a model has to be in each list. None: any of `models`. */
  allowedModels: z
    .array(z.array(z.string().max(300).regex(MODEL_PATTERN)).max(1000))
    .max(20)
    .optional(),
  /** What the run is for; policies refer to it. */
  about: z.strictObject({
    project: label,
    stage: label,
    agent: label,
    model: label,
    task: label,
  }),
});
export type RunRegistration = z.infer<typeof RunRegistrationSchema>;

const tokens = z.number().int().nonnegative();

export const ModelUsageSchema = z.strictObject({
  model: z.string(),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  cacheWriteLongTokens: tokens,
});

export const RunSummarySchema = z.strictObject({
  requests: z.number(),
  denied: z.number(),
  bytesSent: z.number(),
  bytesReceived: z.number(),
  usage: z.array(ModelUsageSchema),
});

export const CredentialStatusSchema = z.strictObject({
  /** The full name, such as `anthropic_api_key`. */
  name: z.string(),
  source: z.enum(["file", "sealed", "missing"]),
  /** What to seal it under, if not its name: its name and address, for a provider set up in the web interface. */
  seal: z.string().optional(),
});
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

/** `PUT /v1/credentials/<name>`: a credential sealed for this proxy. */
export const CredentialInputSchema = z.strictObject({ sealed: z.unknown() });

export const AdminHealthSchema = z.strictObject({
  providers: z.array(z.string()),
  mcp: z.array(z.string()),
  /** Private package registries runs may read. */
  registries: z.array(z.string()).optional(),
  /** Those set up in the web interface, by name: address and kind of credential. */
  webRegistries: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** What to seal credentials for (`@nightmill/sdk/sealed`); absent without a sealing key. */
  sealingKey: z.string().optional(),
  /** By model provider. */
  credentials: z.record(z.string(), CredentialStatusSchema).optional(),
  /** Providers set up in the web interface, as they were given; the others are in the config file. */
  managed: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** Whether a Claude subscription may be used: the operator's choice, in the config file. */
  allowSubscription: z.boolean().optional(),
  /** Whether a model of your own may be set up in the web interface (`webProviders`). */
  allowCustom: z.boolean().optional(),
});
export type AdminHealth = z.infer<typeof AdminHealthSchema>;

export const AdminErrorSchema = z.object({ error: z.string() });
