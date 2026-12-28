import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { RateLimitedError, type RepoRef, rateLimitedUntil, Secret } from "@nightmill/sdk";

export interface GitHubAppOptions {
  /** The app's id or client id, the issuer of its tokens. */
  appId: string;
  privateKey: Secret;
  /** `https://api.github.com`, or `https://<host>/api/v3` for GitHub Enterprise Server. */
  apiUrl: string;
  /** Host of repositories and of git, such as `github.com`. */
  host: string;
  /** For tests: the clock. */
  now?: () => number;
}

/** The host answered with an error. Never contains credentials. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    request: string,
    /** GitHub's own words. */
    readonly detail: string,
  ) {
    super(`GitHub: ${request}: ${detail} (HTTP ${status})`);
    this.name = "GitHubError";
  }
}

export type Permissions = Record<string, string>;

/**
 * What nightmill needs, and nothing more. No `workflows`: a run's commits
 * cannot change CI, because GitHub refuses the push.
 */
export const TOKEN_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  metadata: "read",
} satisfies Permissions;

const MAX_PAGES = 20;
const PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/**
 * GitHub's API through a GitHub App. Installation tokens are made per
 * repository, with only the permissions a call needs, and kept until shortly
 * before they expire.
 */
export class GitHubApp {
  readonly #options: GitHubAppOptions;
  readonly #key: KeyObject;
  readonly #tokens = new Map<string, { token: Secret; expiresAt: number }>();
  readonly #now: () => number;

  constructor(options: GitHubAppOptions) {
    this.#options = { ...options, apiUrl: options.apiUrl.replace(/\/+$/, "") };
    this.#key = createPrivateKey(options.privateKey.reveal());
    this.#now = options.now ?? Date.now;
  }

  repo(repo: RepoRef): { owner: string; name: string } {
    if (repo.host !== this.#options.host) {
      throw new Error(`this GitHub host serves ${this.#options.host}, not ${repo.host}`);
    }
    if (!PATH.test(repo.path)) throw new Error(`not a GitHub repository path: ${repo.path}`);
    const [owner, name] = repo.path.split("/") as [string, string];
    return { owner, name };
  }

  /** A JWT that identifies the app, valid for a few minutes. */
  #appToken(): string {
    const seconds = Math.floor(this.#now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(
      JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: this.#options.appId }),
    );
    const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(this.#key);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  async #request<T>(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
  ): Promise<{ data: T; next: string | undefined }> {
    const url =
      path.startsWith("https://") || path.startsWith("http://")
        ? path
        : `${this.#options.apiUrl}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: auth,
        "x-github-api-version": "2022-11-28",
        "user-agent": "nightmill",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    const text = await response.text();
    if (!response.ok) {
      const until = rateLimitedUntil(response.status, response.headers);
      if (until !== undefined) {
        throw new RateLimitedError(
          `GitHub asks to wait until ${until.toISOString()} (${method} ${path.split("?")[0]})`,
          until,
        );
      }
      let message = response.statusText || "request failed";
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {}
      throw new GitHubError(response.status, `${method} ${path.split("?")[0]}`, message);
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    return { data: (text === "" ? undefined : JSON.parse(text)) as T, next };
  }

  #tokenKey({ path }: RepoRef, permissions: Permissions): string {
    return `${path.toLowerCase()} ${JSON.stringify(permissions)}`;
  }

  /** An installation token for one repository. */
  async token(repo: RepoRef, permissions: Permissions = TOKEN_PERMISSIONS): Promise<Secret> {
    const { owner, name } = this.repo(repo);
    const key = this.#tokenKey(repo, permissions);
    const cached = this.#tokens.get(key);
    if (cached && cached.expiresAt - this.#now() > 5 * 60_000) return cached.token;

    const app = `Bearer ${this.#appToken()}`;
    const installation = await this.#request<{ id: number }>(
      "GET",
      `/repos/${owner}/${name}/installation`,
      app,
    );
    const { data } = await this.#request<{ token: string; expires_at: string }>(
      "POST",
      `/app/installations/${installation.data.id}/access_tokens`,
      app,
      { repositories: [name], permissions },
    ).catch((error: unknown) => {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
      const wanted = Object.entries(permissions).map(([what, access]) => `${what}: ${access}`);
      throw new Error(`the GitHub App needs these permissions: ${wanted.join(", ")}`);
    });
    const token = new Secret(data.token);
    this.#tokens.set(key, { token, expiresAt: Date.parse(data.expires_at) });
    return token;
  }

  /** When the token of the same arguments expires, if there is one. */
  tokenExpiry(repo: RepoRef, permissions: Permissions = TOKEN_PERMISSIONS): Date | undefined {
    const cached = this.#tokens.get(this.#tokenKey(repo, permissions));
    return cached && new Date(cached.expiresAt);
  }

  async api<T>(
    repo: RepoRef,
    method: string,
    path: string,
    body?: unknown,
    permissions: Permissions = TOKEN_PERMISSIONS,
  ): Promise<T> {
    const token = await this.token(repo, permissions);
    return (await this.#request<T>(method, path, `token ${token.reveal()}`, body)).data;
  }

  async graphql<T>(
    repo: RepoRef,
    query: string,
    variables: Record<string, unknown>,
    permissions: Permissions = TOKEN_PERMISSIONS,
  ): Promise<T> {
    const token = await this.token(repo, permissions);
    // On GitHub Enterprise Server it is next to the REST API: `/api/v3` and `/api/graphql`.
    const url = `${this.#options.apiUrl.replace(/\/v3$/, "")}/graphql`;
    const { data } = await this.#request<{
      data: T | null;
      errors?: { type?: string; message: string }[];
    }>("POST", url, `token ${token.reveal()}`, { query, variables });
    // What does not exist is null in the data, and an error besides.
    const error = data.errors?.find(({ type }) => type !== "NOT_FOUND");
    if (error !== undefined || data.data == null) {
      throw new Error(`GitHub: ${error?.message ?? "the query has no result"}`);
    }
    return data.data;
  }

  /** All pages of a list, with the given authorization. */
  async #pages<T>(path: string, auth: string, itemsOf: (data: unknown) => T[]): Promise<T[]> {
    const items: T[] = [];
    let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; next !== undefined; page++) {
      if (page === MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages at ${path}`);
      // Follow only links to the same API.
      if (next.startsWith("http") && !next.startsWith(`${this.#options.apiUrl}/`)) {
        throw new Error("GitHub sent a pagination link to another host");
      }
      const result: { data: unknown; next: string | undefined } = await this.#request<unknown>(
        "GET",
        next,
        auth,
      );
      items.push(...itemsOf(result.data));
      next = result.next;
    }
    return items;
  }

  /**
   * Every repository the app is installed on, in all its installations. Each
   * installation's token may only read metadata.
   */
  async repositories(): Promise<{ path: string; private: boolean; defaultBranch: string }[]> {
    const app = `Bearer ${this.#appToken()}`;
    const installations = await this.#pages<{ id: number }>(
      "/app/installations",
      app,
      (data) => data as { id: number }[],
    );
    const found: { path: string; private: boolean; defaultBranch: string }[] = [];
    for (const { id } of installations) {
      const { data } = await this.#request<{ token: string }>(
        "POST",
        `/app/installations/${id}/access_tokens`,
        app,
        { permissions: { metadata: "read" } },
      );
      const repositories = await this.#pages<{
        full_name: string;
        private: boolean;
        default_branch: string;
        archived?: boolean;
      }>(
        "/installation/repositories",
        `token ${data.token}`,
        (page) => (page as { repositories: never[] }).repositories,
      );
      for (const repository of repositories) {
        if (repository.archived || !PATH.test(repository.full_name)) continue;
        found.push({
          path: repository.full_name,
          private: repository.private,
          defaultBranch: repository.default_branch,
        });
      }
    }
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** All pages of a list. */
  async list<T>(
    repo: RepoRef,
    path: string,
    {
      permissions = TOKEN_PERMISSIONS,
      items: itemsOf = (data) => data as T[],
    }: {
      permissions?: Permissions /** Where a page has its items. */;
      items?: (data: unknown) => T[];
    } = {},
  ): Promise<T[]> {
    const token = await this.token(repo, permissions);
    return this.#pages(path, `token ${token.reveal()}`, itemsOf);
  }

  /** Whether a user may push to the repository. */
  async canWrite(repo: RepoRef, login: string): Promise<boolean> {
    const { owner, name } = this.repo(repo);
    try {
      const { permission } = await this.api<{ permission: string }>(
        repo,
        "GET",
        `/repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return permission === "admin" || permission === "write";
    } catch (error) {
      // Not a user GitHub knows for this repository, such as another app.
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }
}
