import { RateLimitedError, type RepoRef, rateLimitedUntil, type Secret } from "@nightmill/sdk";

export interface BitbucketApiOptions {
  /** An access token of a repository, project or workspace. */
  token: Secret;
  /** For tests. */
  fetch?: typeof fetch;
}

/** Bitbucket answered with an error. Never contains the token. */
export class BitbucketError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    method: string,
    path: string,
  ) {
    super(`Bitbucket answered ${status} to ${method} ${path.split("?")[0]}: ${detail}`);
    this.name = "BitbucketError";
  }
}

export const BITBUCKET_HOST = "bitbucket.org";
const API = "https://api.bitbucket.org/2.0";
const MAX_PAGES = 20;
/** Workspace and repository slugs. */
const SLUG = /^[\w.-]+$/;

/** Bitbucket Cloud's REST API 2.0, with an access token. */
export class BitbucketApi {
  readonly #options: BitbucketApiOptions;
  readonly #fetch: typeof fetch;

  constructor(options: BitbucketApiOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The repository's part of an API path: `/repositories/<workspace>/<slug>`. */
  repository(repo: RepoRef): string {
    if (repo.host !== BITBUCKET_HOST) {
      throw new Error(`${repo.host}/${repo.path} is not on ${BITBUCKET_HOST}`);
    }
    const parts = repo.path.split("/");
    if (parts.length !== 2 || parts.some((part) => !SLUG.test(part) || /^\.+$/.test(part))) {
      throw new Error(`not a Bitbucket repository: ${repo.path}`);
    }
    return `/repositories/${parts.map(encodeURIComponent).join("/")}`;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.#send<T>(method, path, body)).data;
  }

  /** The status of an answer as well, for those where 202 means something else than 200. */
  send<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    return this.#send<T>(method, path, body);
  }

  /** All pages of a list, up to a limit. */
  async list<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    let next: string | undefined = `${path}${separator}pagelen=50`;
    for (let count = 0; count < MAX_PAGES && next !== undefined; count++) {
      const { data }: { data: { values?: T[]; next?: string } } = await this.#send("GET", next);
      items.push(...(data.values ?? []));
      // The next page's full address; only ever on Bitbucket's API.
      next = data.next?.startsWith(`${API}/`) ? data.next.slice(API.length) : undefined;
    }
    return items;
  }

  async #send<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const response = await this.#fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#options.token.reveal()}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      const until = rateLimitedUntil(response.status, response.headers);
      if (until !== undefined) {
        throw new RateLimitedError(
          `Bitbucket asks to wait until ${until.toISOString()} (${method} ${path.split("?")[0]})`,
          until,
        );
      }
      let detail = response.statusText || "request failed";
      try {
        const parsed = JSON.parse(text) as { error?: { message?: unknown; detail?: unknown } };
        const message = parsed.error?.message;
        if (typeof message === "string") {
          detail =
            typeof parsed.error?.detail === "string"
              ? `${message}: ${parsed.error.detail}`
              : message;
        }
      } catch {}
      throw new BitbucketError(response.status, detail.slice(0, 500), method, path);
    }
    return { status: response.status, data: (text === "" ? undefined : JSON.parse(text)) as T };
  }
}
