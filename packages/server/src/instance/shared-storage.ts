import type { Secret } from "@nightmill/sdk";
import type { CopyTarget } from "./backup-copies.js";
import type { InstanceConfig } from "./config.js";
import { COPY_SECRETS, copyKind, prefixedTarget } from "./copy-targets.js";
import { pluginSecrets, type SecretStore } from "./secrets.js";

/** The parts of the storage that servers share, each under names of its own. */
export interface SharedStorage {
  readonly where: string;
  results: CopyTarget;
  logs: CopyTarget;
  recordings: CopyTarget;
}

/**
 * The storage that servers share, if set up. Its secrets are
 * `shared_<kind>_<name>`; without them the server does not start, as it could
 * not show what the others did.
 */
export async function openSharedStorage(
  config: InstanceConfig,
  secrets: SecretStore | undefined,
): Promise<SharedStorage | undefined> {
  const settings = config.sharedStorage;
  if (settings === undefined) return undefined;
  const kind = copyKind(settings);
  const secret = pluginSecrets(config.secretsDirectory, `shared_${kind}`, secrets);
  const credentials: Record<string, Secret> = {};
  for (const name of COPY_SECRETS[kind]) {
    try {
      credentials[name] = await secret(name);
    } catch {
      throw new Error(`sharedStorage: the secret shared_${kind}_${name} is missing`);
    }
  }
  const results = prefixedTarget(settings, credentials, "results-");
  return {
    where: results.where.replace(/results-\*?$/, ""),
    results,
    logs: prefixedTarget(settings, credentials, "logs-"),
    recordings: prefixedTarget(settings, credentials, "recordings-"),
  };
}
