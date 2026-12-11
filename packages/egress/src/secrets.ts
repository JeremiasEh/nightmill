import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";

const NAME = /^[a-z0-9_]+$/;

/**
 * Secrets as files, such as compose secrets: `secret("api_key")` for the
 * provider `anthropic` reads `<directory>/anthropic_api_key`.
 */
export function fileSecrets(directory: string, prefix: string) {
  return async (name: string): Promise<Secret> => {
    if (!NAME.test(name)) throw new Error(`invalid secret name ${name}`);
    const file = join(directory, `${prefix}_${name}`);
    let value: string;
    try {
      value = (await readFile(file, "utf8")).trim();
    } catch {
      throw new Error(`secret ${prefix}_${name} is not configured (expected ${file})`);
    }
    if (value === "") throw new Error(`secret ${prefix}_${name} is empty`);
    return new Secret(value);
  };
}
