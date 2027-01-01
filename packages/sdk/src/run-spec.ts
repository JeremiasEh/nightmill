/**
 * The security rules every run must meet. The control plane checks a spec
 * before it sends it, and the runner checks it again before it starts
 * anything, so a bug or a compromise on one side is not enough.
 */
import { MODEL_PATTERN, PROVIDER_NAME } from "./egress.js";
import type { RunSpec } from "./runner.js";
import { imageRegistry } from "./sealed.js";

/**
 * The value for environment variables that a CLI insists on, such as an API
 * key, but that the egress proxy fills in. Any other value for a variable with
 * a credential-like name is rejected.
 */
export const SECRET_PLACEHOLDER = "nightmill-proxy-managed";

export interface RunSpecProblem {
  /** Where the problem is, such as `env.GITHUB_TOKEN` or `limits.cpus`. */
  field: string;
  message: string;
}

export interface CheckRunSpecOptions {
  /** Allows `container-insecure`. Only for development. */
  allowInsecure?: boolean;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const EGRESS_HOST = new RegExp(`^(?:\\*\\.)?${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);

const CREDENTIAL_NAME =
  /(?:^|_)(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|SSH_KEY|CREDENTIAL|CREDENTIALS|AUTH)(?:_|$)/i;

/** Well-known credential formats. A match is reported by kind, never with the value. */
const CREDENTIAL_PATTERNS: [kind: string, pattern: RegExp][] = [
  ["an API key (sk-…)", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["a GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/],
  ["a GitHub token", /\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a password in URL", /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i],
];

/** A hostname, or `*.` and a hostname matching one subdomain level, as in `RunSpec.egress`. */
export function isEgressHost(host: string): boolean {
  return EGRESS_HOST.test(host);
}

function credentialKind(text: string): string | undefined {
  return CREDENTIAL_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];
}

function isAbsoluteSandboxPath(path: string): boolean {
  return path.startsWith("/") && !path.split("/").includes("..");
}

/** A conservative subset of what git accepts as a branch name. */
function isBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    name
      .split("/")
      .every(
        (part) =>
          /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) &&
          !part.endsWith(".lock") &&
          !part.endsWith("."),
      ) &&
    !name.includes("..")
  );
}

function isPositive(value: number, integer: boolean): boolean {
  return Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value));
}

/** Problems with a run spec; empty when the run may start. */
export function checkRunSpec(spec: RunSpec, options: CheckRunSpecOptions = {}): RunSpecProblem[] {
  const problems: RunSpecProblem[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });

  if (!RUN_ID.test(spec.runId)) {
    problem("runId", "use letters, digits, `_`, `.` and `-`, at most 128 characters");
  }
  if (!PINNED_IMAGE.test(spec.image)) {
    problem("image", "pin the image by digest: `name@sha256:<digest>` or `sha256:<image id>`");
  }
  if (spec.command.length === 0) {
    problem("command", "must not be empty");
  }

  if (spec.isolation === "container-insecure" && options.allowInsecure !== true) {
    problem(
      "isolation",
      "`container-insecure` shares the host kernel and is only allowed in development mode",
    );
  }

  const limits: [keyof RunSpec["limits"], boolean][] = [
    ["cpus", false],
    ["memoryMb", true],
    ["pids", true],
    ["timeoutSeconds", true],
  ];
  for (const [name, integer] of limits) {
    if (!isPositive(spec.limits[name], integer)) {
      problem(`limits.${name}`, `must be a positive ${integer ? "integer" : "number"}`);
    }
  }

  if (!isAbsoluteSandboxPath(spec.workspace.path)) {
    problem("workspace.path", "must be an absolute path without `..`");
  }
  if (!isBranchName(spec.workspace.branch)) {
    problem(
      "workspace.branch",
      "use letters, digits, `.`, `_`, `-` and `/` between path segments, as in `nightmill/ticket-12`",
    );
  }

  spec.egress.forEach((host, index) => {
    if (!isEgressHost(host)) {
      problem(
        `egress[${index}]`,
        "use a lowercase hostname or `*.` and a hostname, without scheme, port or path",
      );
    }
  });

  spec.models.forEach((provider, index) => {
    if (!PROVIDER_NAME.test(provider)) {
      problem(`models[${index}]`, "use a provider name such as `anthropic`");
    }
  });

  (spec.allowedModels ?? []).forEach((list, index) => {
    if (list.length > 1000) problem(`allowedModels[${index}]`, "name at most 1000 models");
    list.forEach((model, at) => {
      if (!MODEL_PATTERN.test(model) || model.length > 300) {
        problem(
          `allowedModels[${index}][${at}]`,
          "use `<provider>/<model>`, or a pattern such as `openai/*` with `*` only at the end",
        );
      }
    });
  });
  if ((spec.allowedModels ?? []).length > 20) problem("allowedModels", "give at most 20 lists");

  (spec.registries ?? []).forEach((name, index) => {
    if (!PROVIDER_NAME.test(name)) {
      problem(`registries[${index}]`, "use the name of a package registry, such as `npm`");
    }
  });

  spec.mcp.forEach((server, index) => {
    if (!PROVIDER_NAME.test(server)) {
      problem(`mcp[${index}]`, "use the name of an MCP server, such as `issues`");
    }
  });

  for (const [name, value] of Object.entries(spec.env)) {
    // A switch, such as `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`, holds no credential.
    const flag = /^(?:0|1|true|false)$/.test(value);
    if (CREDENTIAL_NAME.test(name) && value !== SECRET_PLACEHOLDER && !flag) {
      problem(
        `env.${name}`,
        `looks like a credential; credentials stay outside the sandbox (use \`${SECRET_PLACEHOLDER}\` if the CLI needs the variable set)`,
      );
      continue;
    }
    const kind = credentialKind(value);
    if (kind !== undefined) {
      problem(`env.${name}`, `contains what looks like ${kind}`);
    }
  }
  spec.command.forEach((arg, index) => {
    const kind = credentialKind(arg);
    if (kind !== undefined) {
      problem(`command[${index}]`, `contains what looks like ${kind}`);
    }
  });
  spec.files.forEach((file, index) => {
    if (!isAbsoluteSandboxPath(file.path)) {
      problem(`files[${index}].path`, "must be an absolute path without `..`");
    }
    const kind = credentialKind(file.content);
    if (kind !== undefined) {
      problem(`files[${index}].content`, `contains what looks like ${kind}`);
    }
  });

  const login = spec.registryLogin;
  if (login !== undefined) {
    // A login goes only to the registry the image comes from.
    if (login.registry !== imageRegistry(spec.image)) {
      problem("registryLogin.registry", "must be the registry of the image");
    }
    if (!/^[^\s:]{1,256}$/.test(login.username)) {
      problem("registryLogin.username", "use 1 to 256 characters without spaces or `:`");
    }
    const sealed = login.password as unknown as Record<string, unknown> | null;
    if (
      typeof sealed !== "object" ||
      sealed === null ||
      sealed.v !== 1 ||
      !["key", "nonce", "data"].every((field) => typeof sealed[field] === "string")
    ) {
      problem("registryLogin.password", "must be sealed for the runner");
    }
  }

  return problems;
}
