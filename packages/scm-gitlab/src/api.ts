import { RateLimitedError, type RepoRef, rateLimitedUntil, type Secret } from "@nightmill/sdk";

export interface GitLabApiOptions {
  /** The instance, such as `https://gitlab.com`. */
  url: string;
  token: Secret;
  /** For tests. */
  fetch?: typeof fetch;
}

/** GitLab answered with an error. Never contains the token. */
export class GitLabError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    method: string,
    path: string,
  ) {
    super(`GitLab answered ${status} to ${method} ${path.split("?")[0]}: ${detail}`);
    this.name = "GitLabError";
  }
}

const MAX_PAGES = 20;

/** GitLab's REST API v4 with an access token. */
export class GitLabApi {
  readonly #options: GitLabApiOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  /** Host of the repositories, such as `gitlab.com`. */
  readonly host: string;
  #me: Promise<{ id: number; username: string }> | undefined;
  readonly #roles = new Map<string, Promise<number>>();

  constructor(options: GitLabApiOptions) {
    this.#options = options;
    const url = new URL(options.url);
    this.host = url.host;
    this.#base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The instance's web address, such as `https://gitlab.com`. */
  get web(): string {
    return this.#base;
  }

  /** The project's part of an API path. */
  project(repo: RepoRef): string {
    if (repo.host !== this.host) {
      throw new Error(`${repo.host}/${repo.path} is not on ${this.host}`);
    }
    if (
      !/^[\w.-]+(\/[\w.-]+)+$/.test(repo.path) ||
      repo.path.split("/").some((part) => /^\.+$/.test(part))
    ) {
      throw new Error(`not a GitLab project: ${repo.path}`);
    }
    return `/projects/${encodeURIComponent(repo.path)}`;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.#send<T>(method, path, body)).data;
  }

  /** All pages of a list, up to a limit. */
  async list<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    let page = "1";
    for (let count = 0; count < MAX_PAGES; count++) {
      const { data, next } = await this.#send<T[]>(
        "GET",
        `${path}${separator}per_page=100&page=${page}`,
      );
      items.push(...data);
      if (next === "") return items;
      page = next;
    }
    return items;
  }

  /** The token's own user. */
  me(): Promise<{ id: number; username: string }> {
    this.#me ??= this.request<{ id: number; username: string }>("GET", "/user").catch((error) => {
      this.#me = undefined;
      throw error;
    });
    return this.#me;
  }

  /** A user's role in the project, with inherited ones: 30 is Developer. 0 if none. */
  role(repo: RepoRef, userId: number): Promise<number> {
    const key = `${repo.path}\n${userId}`;
    let role = this.#roles.get(key);
    if (role === undefined) {
      role = this.request<{ access_level: number; state?: string }>(
        "GET",
        `${this.project(repo)}/members/all/${userId}`,
      ).then(
        (member) =>
          member.state === undefined || member.state === "active" ? member.access_level : 0,
        (error) => {
          if (error instanceof GitLabError && error.status === 404) return 0;
          this.#roles.delete(key);
          throw error;
        },
      );
      this.#roles.set(key, role);
      // Roles change; remember them for a minute at most.
      setTimeout(() => this.#roles.delete(key), 60_000).unref();
    }
    return role;
  }

  async #send<T>(method: string, path: string, body?: unknown): Promise<{ data: T; next: string }> {
    const response = await this.#fetch(`${this.#base}/api/v4${path}`, {
      method,
      headers: {
        "private-token": this.#options.token.reveal(),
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
          `GitLab asks to wait until ${until.toISOString()} (${method} ${path.split("?")[0]})`,
          until,
        );
      }
      let detail = response.statusText || "request failed";
      try {
        const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
        const message = parsed.message ?? parsed.error;
        if (message !== undefined)
          detail = typeof message === "string" ? message : JSON.stringify(message);
      } catch {}
      throw new GitLabError(response.status, detail.slice(0, 500), method, path);
    }
    return {
      data: (text === "" ? undefined : JSON.parse(text)) as T,
      next: response.headers.get("x-next-page") ?? "",
    };
  }
}
