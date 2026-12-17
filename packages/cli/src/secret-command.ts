import { type SecretStore, SecretStoreError } from "@nightmill/server";
import { UsageError } from "./commands.js";

export interface SecretEnvironment {
  store: SecretStore;
  /** All of standard input: values are not given as arguments, which end up in the history. */
  readInput: () => Promise<string>;
  write: (text: string) => void;
}

/** Runs `nightmill secret …`. */
export async function runSecretCommand(args: string[], env: SecretEnvironment): Promise<void> {
  const [command, name, ...rest] = args;
  const { store, write } = env;
  if (rest.length > 0) throw new UsageError(`too many arguments for secret ${command}`);
  try {
    switch (command) {
      case "list": {
        const secrets = await store.list();
        if (secrets.length === 0) write("No secrets are set in nightmill.\n");
        for (const { name, updatedAt, updatedBy } of secrets) {
          const when = updatedAt.toISOString().slice(0, 16).replace("T", " ");
          write(`${name}  set ${when} UTC by ${updatedBy}\n`);
        }
        return;
      }
      case "set":
        if (name === undefined) throw new UsageError("which? nightmill secret set <name> < file");
        await store.set(name, await env.readInput(), { name: "the command line" });
        write(`${name} is set; the server restarts to use it\n`);
        return;
      case "remove":
        if (name === undefined) throw new UsageError("which? nightmill secret remove <name>");
        if (!(await store.remove(name))) throw new UsageError(`${name} is not set in nightmill`);
        write(`${name} is removed; the server restarts\n`);
        return;
      default:
        throw new UsageError("use: nightmill secret list|set <name>|remove <name>");
    }
  } catch (error) {
    if (error instanceof SecretStoreError) throw new UsageError(error.message);
    throw error;
  }
}
