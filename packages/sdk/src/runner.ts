/**
 * Runners: where runs execute. Docker with gVisor, Kubernetes Agent Sandbox,
 * microVMs, ...
 *
 * A run gets a copy of the repository, never a mount of the host directory,
 * and no credentials. Its only way out is the egress proxy, which allows the
 * hosts in `egress` and the model providers in `models`. After the run the sandbox is thrown away; only the result
 * bundle and the logs remain.
 */

import type { SandboxFile } from "./agent.js";
import type { ModelUsage } from "./model.js";
import type { SealedSecret } from "./sealed.js";

/**
 * - `gvisor`, `microvm`: a separate kernel boundary. Production-ready.
 * - `container-insecure`: a plain container sharing the host kernel. Only for
 *   development, and only when explicitly allowed.
 */
export const ISOLATIONS = ["gvisor", "microvm", "container-insecure"] as const;
export type Isolation = (typeof ISOLATIONS)[number];

export interface RunLimits {
  cpus: number;
  memoryMb: number;
  /** Maximum number of processes. */
  pids: number;
  timeoutSeconds: number;
}

/** What a run is for. Text that does not apply is empty. */
export interface RunAbout {
  /** The project's short name. */
  project: string;
  stage: string;
  agent: string;
  /** `<provider>/<model>`. */
  model: string;
  /** The task that started it, if it was not a ticket. */
  task: string;
}

export interface RunSpec {
  runId: string;
  /** Image reference pinned by digest (`name@sha256:...`) or an image id (`sha256:...`). */
  image: string;
  command: string[];
  env: Record<string, string>;
  files: SandboxFile[];
  workspace: {
    /** Location of a git bundle the runner unpacks into the sandbox. */
    bundle: string;
    /** Branch to check out; the run commits to it. */
    branch: string;
    /** Absolute path of the working copy inside the sandbox. */
    path: string;
  };
  /** Hostnames the run may reach through the egress proxy; `*.example.com` matches one subdomain level. */
  egress: string[];
  /** Model providers the run may call through the egress proxy, such as `anthropic`; see `modelEndpoint`. */
  models: string[];
  /** MCP servers the run may use through the egress proxy; see `mcpEndpoint`. */
  mcp: string[];
  /** Private package registries the run may read through the egress proxy; see `registryEndpoint`. */
  registries?: string[] | undefined;
  /**
   * The models the run may call, as lists of `<provider>/<model>` or patterns
   * ending in `*`; a model has to be in each. The egress proxy refuses others.
   * Without it, any model of `models`.
   */
  allowedModels?: string[][] | undefined;
  /** For the policies of the egress proxy. */
  about: RunAbout;
  isolation: Isolation;
  limits: RunLimits;
  /** The login to pull `image` with, where its registry needs one. */
  registryLogin?: RegistryLogin | undefined;
}

/**
 * A login to a private image registry, to pull a run's image. The password or
 * token is sealed for the runner (`@nightmill/sdk/sealed`) under
 * `registryLoginSeal(registry, username)`: the control plane passes it on but
 * cannot read it, and it opens for that registry and user only.
 */
export interface RegistryLogin {
  /** As `imageRegistry` gives it, such as `registry.example.com` or `docker.io`. */
  registry: string;
  username: string;
  password: SealedSecret;
}

export const RUN_END_REASONS = [
  "exited",
  "timeout",
  "cancelled",
  "out-of-memory",
  "error",
] as const;
export type RunEndReason = (typeof RUN_END_REASONS)[number];

export type RunnerEvent =
  | { type: "output"; stream: "stdout" | "stderr"; line: string }
  | {
      type: "end";
      reason: RunEndReason;
      exitCode?: number;
      /** Location of a git bundle with the branch as the run left it. */
      resultBundle?: string;
      /** Id (`sha256:...`) of the image, if this was an image build that succeeded. */
      image?: string;
      /** Tokens the run used, by model (`<provider>/<model>`), as counted on its way out. */
      usage?: ModelUsage[];
      /** Why the run ended this way, for `error` in particular. Never contains credentials. */
      message?: string;
    };

export interface RunHandle {
  readonly runId: string;
  /** Output as it happens, ending with exactly one `end` event. */
  events(): AsyncIterable<RunnerEvent>;
  cancel(): Promise<void>;
}

/** Where a model provider's credential comes from, as the egress proxy sees it. */
export interface ModelCredentialStatus {
  /** Such as `anthropic_api_key`. */
  name: string;
  source: "file" | "sealed" | "missing";
  /** What to seal it under, if not its name: for a provider set up in the web interface, name and address. */
  seal?: string | undefined;
}

/**
 * The model credentials of the runner's egress proxy. They are sealed for the
 * proxy (`@nightmill/sdk/sealed`): whoever passes them on cannot read them.
 */
export interface ModelAccess {
  status(): Promise<{
    /** What to seal for; absent if the proxy has no sealing key. */
    sealingKey?: string;
    /** By model provider. */
    credentials: Record<string, ModelCredentialStatus>;
    /** Providers set up in the web interface, by name; absent where the proxy has none to offer. */
    managed?: Record<string, Record<string, unknown>>;
    /** Whether the operator allows a Claude subscription. */
    allowSubscription?: boolean;
    /** Whether the operator allows a model of your own, at an address an admin chooses. */
    allowCustom?: boolean;
    /** The private package registries runs may read, by name. */
    registries?: string[];
    /** Those set up in the web interface: address and kind of credential; absent where none may be. */
    webRegistries?: Record<string, Record<string, unknown>>;
  }>;
  set(name: string, sealed: unknown): Promise<void>;
  /** Sets up a model provider, such as `{ kind: "openai" }`; the proxy checks it. */
  setProvider?(name: string, provider: unknown): Promise<void>;
  removeProvider?(name: string): Promise<void>;
  /** Sets up a package registry, such as `{ url, credential, sealed }`; the proxy checks it. */
  setRegistry?(name: string, registry: unknown): Promise<void>;
  removeRegistry?(name: string): Promise<void>;
  /** The models a provider offers, as it lists them, such as `claude-opus-5-5`. */
  models?(name: string): Promise<string[]>;
}

/** The egress proxy refused a credential: 400, 404 or 409, with its reason. */
export class ModelAccessError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ModelAccessError";
  }
}

export interface Runner {
  /** Which isolations this runner can provide. */
  readonly isolations: readonly Isolation[];
  /** With an egress proxy that takes sealed credentials. */
  readonly modelAccess?: ModelAccess | undefined;
  /** The public key registry logins are sealed for; absent where the runner takes none. */
  readonly sealingKey?: string | undefined;
  /** Implementations must reject a spec that fails `checkRunSpec`, with a `RunRejectedError`. */
  start(spec: RunSpec): Promise<RunHandle>;
}

/** A run the runner refuses to start. Nothing was created for it. */
export class RunRejectedError extends Error {
  constructor(readonly problems: string[]) {
    super(`run rejected: ${problems.join("; ")}`);
    this.name = "RunRejectedError";
  }
}
