import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** A nightmill the command line is signed in to. */
export interface Server {
  token: string;
  email?: string;
}

export interface Config {
  /** The address of the nightmill commands go to. */
  current?: string;
  servers: Record<string, Server>;
}

/** Where the configuration is: the user's own, readable only by them. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NIGHTMILL_CONFIG) return env.NIGHTMILL_CONFIG;
  const base =
    process.platform === "win32"
      ? (env.APPDATA ?? path.join(homedir(), "AppData", "Roaming"))
      : (env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"));
  return path.join(base, "nightmill", "cli.json");
}

export async function loadConfig(file: string): Promise<Config> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: {} };
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<Config>;
  return {
    ...(typeof parsed.current === "string" ? { current: parsed.current } : {}),
    servers: typeof parsed.servers === "object" && parsed.servers !== null ? parsed.servers : {},
  };
}

/** Written whole, then moved into place, so that a crash leaves the old one. */
export async function saveConfig(file: string, config: Config): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

/** `https://nightmill.example.com/` and `nightmill.example.com` are the same nightmill. */
export function normalizeUrl(text: string): string {
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  const url = new URL(withScheme);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`give only the address of nightmill, such as ${url.origin}`);
  }
  if (url.protocol === "http:" && !isLocal(url.hostname)) {
    throw new Error(`${url.origin} is not https: the token would travel readable`);
  }
  return url.origin;
}

const isLocal = (host: string) =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

/** The nightmill to talk to, and the token for it: the environment wins over the file. */
export function target(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): { url: string; token: string } | undefined {
  const url = env.NIGHTMILL_URL ? normalizeUrl(env.NIGHTMILL_URL) : config.current;
  if (url === undefined) return undefined;
  const token = env.NIGHTMILL_TOKEN ?? config.servers[url]?.token;
  return token === undefined ? undefined : { url, token };
}
