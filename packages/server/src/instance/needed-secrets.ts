import { hasRecordingStorage, type InstanceConfig } from "./config.js";
import { COPY_SECRETS, copyKind } from "./copy-targets.js";

/** A secret the configuration uses, for the web interface's list of secrets. */
export interface NeededSecret {
  name: string;
  /** What it is for, as people read it. */
  for: string;
  /** Without it, the part still works, with less. */
  optional: boolean;
}

/** The code hosts whose plugin reads a token: the secret is `<name>_token`. */
const TOKEN_HOSTS = new Set(["gitlab", "bitbucket"]);
/** The trackers with a secret of their own. */
const TRACKER_SECRETS: Record<string, { name: string; for: string }> = {
  jira: { name: "jira_api_token", for: "Jira: the API token or personal access token" },
  linear: { name: "linear_api_key", for: "Linear: the API key" },
};

/**
 * The secrets the configuration uses, from files, Vault or nightmill's store:
 * what the web interface asks for. Never their values, which it does not know.
 */
export function neededSecrets(config: InstanceConfig): NeededSecret[] {
  const needed: NeededSecret[] = [];
  const add = (name: string, purpose: string, optional = false) => {
    if (!needed.some((each) => each.name === name)) {
      needed.push({ name, for: purpose, optional });
    }
  };
  for (const [name, settings] of Object.entries(config.scm)) {
    if (name === "github" && (settings as { appId?: unknown }).appId !== undefined) {
      add("github_private_key", "GitHub: the app's private key");
    }
    if (TOKEN_HOSTS.has(name)) add(`${name}_token`, `${titleOf(name)}: the access token`);
  }
  for (const project of config.projects) {
    const tracker = TRACKER_SECRETS[project.tracker.plugin];
    if (tracker !== undefined) add(tracker.name, tracker.for);
  }
  const oidc = config.login.oidc;
  if (oidc !== undefined && !oidc.publicClient) {
    add("oidc_client_secret", `Sign-in with ${oidc.name}: the client secret`);
  }
  for (const [name, channel] of Object.entries(config.notifications)) {
    add(`notifications_${name}`, `Notifications to ${name}: the address`);
    if (channel.kind === "webhook") {
      add(`notifications_${name}_signing_key`, `Notifications to ${name}: signs them`, true);
    }
  }
  for (const name of Object.keys(config.audit.forward)) {
    add(`audit_${name}`, `Audit log to ${name}: the address`);
    add(`audit_${name}_header`, `Audit log to ${name}: a header, such as a token`, true);
    add(`audit_${name}_signing_key`, `Audit log to ${name}: signs it`, true);
  }
  // `external` stages of the library and the flows, for all projects and each group.
  const scopes = [config.policies, ...Object.values(config.policies.groups)];
  const stages = scopes.flatMap((scope) => [
    ...Object.entries(scope.stages ?? {}),
    ...Object.values(scope.flows ?? {}).flatMap((flow) =>
      [...flow.versions, ...(flow.draft ? [flow.draft] : [])].flatMap((version) =>
        Object.entries(version.stages ?? {}),
      ),
    ),
  ]);
  for (const [name, stage] of stages) {
    const { kind, secret } = stage as { kind?: unknown; secret?: unknown };
    if (kind === "external" && typeof secret === "string") {
      add(`stages_${secret}`, `The external stage \`${name}\`: signs its calls and answers`);
    }
  }
  const copies = config.backups.copies;
  if (copies !== undefined) {
    const kind = copyKind(copies);
    for (const name of COPY_SECRETS[kind]) add(`${kind}_${name}`, `Copies of the backups: ${name}`);
  }
  if (hasRecordingStorage(config.recordings)) {
    const kind = copyKind(config.recordings);
    for (const name of COPY_SECRETS[kind]) {
      add(`recordings_${kind}_${name}`, `Test recordings: ${name}`);
    }
  }
  return needed;
}

const titleOf = (name: string) => ({ gitlab: "GitLab", bitbucket: "Bitbucket" })[name] ?? name;
