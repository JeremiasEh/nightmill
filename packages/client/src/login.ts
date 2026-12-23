import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { Api, ApiError } from "./api.js";
import type { Paint } from "./format.js";

/** Opens the page in the person's browser; if that fails, they open it themselves. */
export function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The address is printed too.
  }
}

/**
 * Signs in through the browser: nightmill gives a code, the person confirms
 * it on nightmill's page, and the command line picks up a token that acts as
 * them. Returns the token and whose it is.
 */
export async function signIn(options: {
  url: string;
  out: (text: string) => void;
  paint: Paint;
  open: ((url: string) => void) | undefined;
  sleep: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  version?: string;
  name?: string;
}): Promise<{ token: string; email: string }> {
  const api = new Api(options.url, undefined, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.version ? { version: options.version } : {}),
  });
  const started = await api.post<{
    id: string;
    secret: string;
    code: string;
    url: string;
    expiresIn: number;
    interval: number;
  }>("/cli/logins", { name: options.name ?? hostname() });
  const { paint, out } = options;
  out(`Your code: ${paint.bold(started.code)}`);
  out(`Confirm it in the browser, logged in to nightmill: ${started.url}`);
  options.open?.(started.url);
  const until = Date.now() + started.expiresIn * 1000;
  while (Date.now() < until) {
    await options.sleep(Math.max(1, started.interval) * 1000);
    try {
      const { status, data } = await api.request<{ token: string; email: string }>(
        "POST",
        `/cli/logins/${started.id}/token`,
        { secret: started.secret },
      );
      if (status === 200) return data;
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        throw new Error("the sign-in was refused in the browser");
      }
      if (error instanceof ApiError && error.status === 404) {
        throw new Error("the sign-in ended before it was confirmed: run `nightmill login` again");
      }
      // A network hiccup: ask again.
      if (!(error instanceof ApiError && error.status === 0)) throw error;
    }
  }
  throw new Error("nobody confirmed the code in time: run `nightmill login` again");
}
