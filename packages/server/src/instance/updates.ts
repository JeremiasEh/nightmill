import { z } from "zod";

/** Where releases come from: the same place as the installer's. */
export const RELEASES = "JeremiasEh/nightmill";
const LATEST = `https://api.github.com/repos/${RELEASES}/releases/latest`;

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** Only the tag is used: the link is made here, so the answer cannot point elsewhere. */
const Latest = z.object({
  tag_name: z.string().regex(/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/),
  published_at: z.string().max(40).nullish(),
});

export interface Release {
  version: string;
  url: string;
  publishedAt: string | null;
}

export interface UpdateStatus {
  /** `false`: `updates.check` is off. */
  enabled: boolean;
  /** This server's version; `dev` for a build that is not a release. */
  current: string;
  latest: Release | null;
  /** A newer release than this server. */
  available: boolean;
  checkedAt: string | null;
  /** Why the last check failed, if it did. */
  error: string | null;
}

/** -1, 0 or 1; undefined if either is not a release version such as 1.2.3. */
export function compareVersions(a: string, b: string): number | undefined {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) return undefined;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(x[index]) - Number(y[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * Asks GitHub now and then for the latest release, so that administrators
 * learn of updates. It sends nothing about the instance; it only reads.
 */
export class UpdateCheck {
  #latest: Release | null = null;
  #checkedAt: Date | null = null;
  #error: string | null = null;
  #timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly options: {
      enabled: boolean;
      current: string;
      fetch?: typeof fetch;
      now?: () => Date;
    },
  ) {}

  /** The first check a minute after the start, then every 12 hours. */
  start(): void {
    if (!this.options.enabled) return;
    const first = setTimeout(() => void this.check(), 60_000);
    const every = setInterval(() => void this.check(), 12 * 60 * 60_000);
    first.unref();
    every.unref();
    this.#timers = [first, every];
  }

  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers = [];
  }

  async check(): Promise<void> {
    const now = this.options.now?.() ?? new Date();
    try {
      const response = await (this.options.fetch ?? fetch)(LATEST, {
        headers: { accept: "application/vnd.github+json", "user-agent": "nightmill" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      if (Number(response.headers.get("content-length") ?? 0) > 1_000_000) {
        throw new Error("GitHub's answer is too long");
      }
      const text = await response.text();
      if (text.length > 1_000_000) throw new Error("GitHub's answer is too long");
      const latest = Latest.safeParse(JSON.parse(text));
      if (!latest.success) throw new Error("GitHub's answer has no release version");
      const version = latest.data.tag_name.slice(1);
      this.#latest = {
        version,
        url: `https://github.com/${RELEASES}/releases/tag/v${version}`,
        publishedAt: latest.data.published_at ?? null,
      };
      this.#error = null;
    } catch (error) {
      this.#error = error instanceof Error ? error.message : String(error);
    }
    this.#checkedAt = now;
  }

  status(): UpdateStatus {
    const { enabled, current } = this.options;
    const latest = enabled ? this.#latest : null;
    return {
      enabled,
      current,
      latest,
      available: latest !== null && compareVersions(latest.version, current) === 1,
      checkedAt: enabled ? (this.#checkedAt?.toISOString() ?? null) : null,
      error: enabled ? this.#error : null,
    };
  }
}
