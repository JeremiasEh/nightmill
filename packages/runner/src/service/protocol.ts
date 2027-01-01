/**
 * The runner service's HTTP API, spoken over a unix socket. The control plane
 * uses it to start runs; it never gets the Docker socket itself.
 *
 * | Method | Path                      | Does                                          |
 * |--------|---------------------------|-----------------------------------------------|
 * | GET    | /v1/health                | Isolations the runner offers, and its sealing key |
 * | POST   | /v1/runs                  | Starts a run (body: a run spec)               |
 * | POST   | /v1/images                | Starts an image build; its id works like a run's |
 * | GET    | /v1/runs/:id              | State of a run                                |
 * | GET    | /v1/runs/:id/events?after | Events as NDJSON, from the one after `after`  |
 * | POST   | /v1/runs/:id/cancel       | Cancels a run                                 |
 *
 * Every request carries `Authorization: Bearer <token>`.
 */
import { ModelUsageSchema } from "@nightmill/egress/client";
import {
  type ImageBuildSpec,
  ISOLATIONS,
  RUN_END_REASONS,
  type RunnerEvent,
  type RunSpec,
} from "@nightmill/sdk";
import { z } from "zod";

export const API_PREFIX = "/v1";

const finite = z.number().finite();

const LimitsSchema = z.strictObject({
  cpus: finite,
  memoryMb: finite,
  pids: finite,
  timeoutSeconds: finite,
});

const RegistryLoginSchema = z.strictObject({
  registry: z.string(),
  username: z.string(),
  password: z.strictObject({
    v: z.literal(1),
    key: z.string(),
    nonce: z.string(),
    data: z.string(),
  }),
});

const AboutSchema = z.strictObject({
  project: z.string(),
  stage: z.string(),
  agent: z.string(),
  model: z.string(),
  task: z.string(),
});

/** Shape only; `checkRunSpec` and the runner check the content. */
export const RunSpecSchema: z.ZodType<RunSpec> = z.strictObject({
  runId: z.string(),
  image: z.string(),
  command: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  files: z.array(z.strictObject({ path: z.string(), content: z.string() })),
  workspace: z.strictObject({ bundle: z.string(), branch: z.string(), path: z.string() }),
  egress: z.array(z.string()),
  models: z.array(z.string()),
  mcp: z.array(z.string()),
  allowedModels: z.array(z.array(z.string())).optional(),
  about: AboutSchema,
  isolation: z.enum(ISOLATIONS),
  limits: LimitsSchema,
  registryLogin: RegistryLoginSchema.optional(),
});

/** Shape only; `checkImageBuildSpec` and the runner check the content. */
export const ImageBuildSpecSchema: z.ZodType<ImageBuildSpec> = z.strictObject({
  buildId: z.string(),
  project: z.string(),
  base: z.string(),
  context: z.string(),
  contextId: z.string(),
  dockerfile: z.string(),
  egress: z.array(z.string()),
  about: AboutSchema,
  isolation: z.enum(ISOLATIONS),
  limits: LimitsSchema,
  registryLogin: RegistryLoginSchema.optional(),
});

export const RunnerEventSchema: z.ZodType<RunnerEvent> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("output"),
    stream: z.enum(["stdout", "stderr"]),
    line: z.string(),
  }),
  z.strictObject({
    type: z.literal("end"),
    reason: z.enum(RUN_END_REASONS),
    exitCode: z.number().int().optional(),
    resultBundle: z.string().optional(),
    image: z.string().optional(),
    usage: z.array(ModelUsageSchema).optional(),
    message: z.string().optional(),
  }),
]) as z.ZodType<RunnerEvent>;

/** One line of the event stream. `seq` counts from 1 within a run. */
export const EventEnvelopeSchema = z.strictObject({
  seq: z.number().int().positive(),
  event: RunnerEventSchema,
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export const HealthSchema = z.object({
  isolations: z.array(z.enum(ISOLATIONS)),
  /** What registry logins are sealed for; absent if the runner has no sealing key. */
  sealingKey: z.string().optional(),
});
export type Health = z.infer<typeof HealthSchema>;

/** `GET /v1/models`: the egress proxy's model credentials. */
export const ModelAccessStatusSchema = z.strictObject({
  sealingKey: z.string().optional(),
  credentials: z.record(
    z.string(),
    z.strictObject({
      name: z.string(),
      source: z.enum(["file", "sealed", "missing"]),
      seal: z.string().optional(),
    }),
  ),
  managed: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  allowSubscription: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
  registries: z.array(z.string()).optional(),
  webRegistries: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

/** `PUT /v1/models/credentials/<name>`: a credential sealed for the egress proxy. */
export const SealedCredentialSchema = z.strictObject({ sealed: z.unknown() });

/** `POST /orphans`: the runs that go on; pods of others are left behind. */
export const RunningRunsSchema = z.strictObject({
  running: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).max(100_000),
});
export const RemovedSchema = z.strictObject({ removed: z.int().min(0) });

export const RunStateSchema = z.strictObject({
  runId: z.string(),
  state: z.enum(["running", "ended"]),
  /** Number of the last event so far. */
  lastSeq: z.number().int().nonnegative(),
});
export type RunState = z.infer<typeof RunStateSchema>;

export const ErrorBodySchema = z.object({
  error: z.string(),
  /** Set when a run was rejected. */
  problems: z.array(z.string()).optional(),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
