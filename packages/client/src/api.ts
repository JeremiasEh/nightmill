/** What nightmill answered when it refused, with its words. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Talks to nightmill's API, as the token's person or script. */
export class Api {
  readonly url: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #agent: string;

  constructor(
    url: string,
    token: string | undefined,
    options: { fetch?: typeof fetch; version?: string } = {},
  ) {
    this.url = url;
    this.#token = token;
    this.#fetch = options.fetch ?? fetch;
    this.#agent = `nightmill-cli/${options.version ?? "dev"}`;
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    route: string,
    body?: unknown,
  ): Promise<{ status: number; data: T; text: string }> {
    const headers: Record<string, string> = { "user-agent": this.#agent };
    if (this.#token !== undefined) headers.authorization = `Bearer ${this.#token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.#fetch(`${this.url}/api/v1${route}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      const cause = (error as Error & { cause?: Error }).cause;
      throw new ApiError(
        `${this.url} cannot be reached: ${(cause ?? (error as Error)).message}`,
        0,
      );
    }
    const text = await response.text();
    let data: unknown;
    try {
      data = text === "" ? undefined : JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const said = (data as { error?: unknown } | undefined)?.error;
      const message =
        response.status === 401 && this.#token !== undefined
          ? "nightmill does not know this sign-in (any more): run `nightmill login`"
          : typeof said === "string"
            ? said
            : `${this.url} answered ${response.status}`;
      throw new ApiError(message, response.status);
    }
    return { status: response.status, data: data as T, text };
  }

  async get<T>(route: string): Promise<T> {
    return (await this.request<T>("GET", route)).data;
  }

  /** The answer as it is, such as CSV. */
  async getText(route: string): Promise<string> {
    return (await this.request<unknown>("GET", route)).text;
  }

  async post<T>(route: string, body?: unknown): Promise<T> {
    return (await this.request<T>("POST", route, body ?? {})).data;
  }
}
