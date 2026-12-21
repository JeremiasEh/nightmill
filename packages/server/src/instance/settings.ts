import type { Logger } from "@nightmill/sdk";
import type pg from "pg";
import {
  type InstanceConfig,
  isSettingsKey,
  parseInstanceConfig,
  type RawConfig,
  SETTINGS_KEYS,
  type SettingsKey,
} from "./config.js";

/** Where a setting comes from: `nightmill.yaml`, the settings changed in nightmill, or neither. */
export type SettingSource = "file" | "store" | "default";

export interface SettingsVersion {
  version: number;
  document: RawConfig;
  authorId: string | null;
  authorName: string;
  comment: string;
  createdAt: Date;
}

export interface Settings {
  config: InstanceConfig;
  /** The stored version in `config`; 0 if nothing was ever stored. */
  version: number;
  /** Set in `nightmill.yaml`: only the file counts. */
  locked: boolean;
  sources: Record<SettingsKey, SettingSource>;
  /** The stored settings that count, those the file does not set. */
  stored: RawConfig;
}

/** Refused: why, for the person who tried. */
export class SettingsError extends Error {
  constructor(
    message: string,
    readonly code: "locked" | "conflict" | "invalid",
  ) {
    super(message);
  }
}

/** The settings without the parts that only `nightmill.yaml` may set. */
export function withoutSettings(file: RawConfig): RawConfig {
  return Object.fromEntries(Object.entries(file).filter(([key]) => !isSettingsKey(key)));
}

/**
 * The configuration that counts: `nightmill.yaml`, and for each setting it
 * leaves out, the stored one. Throws if the two together are not valid.
 */
export function combine(file: RawConfig, stored: RawConfig, source: string): Settings {
  const merged: RawConfig = { ...file };
  const sources = {} as Record<SettingsKey, SettingSource>;
  const counted: RawConfig = {};
  for (const key of SETTINGS_KEYS) {
    if (key in file) {
      sources[key] = "file";
    } else if (key in stored) {
      sources[key] = "store";
      merged[key] = stored[key];
      counted[key] = stored[key];
    } else {
      sources[key] = "default";
    }
  }
  const config = parseInstanceConfig(merged, source);
  return { config, version: 0, locked: config.settings.locked, sources, stored: counted };
}

interface Row {
  version: number;
  document: RawConfig;
  author_id: string | null;
  author_name: string;
  comment: string;
  created_at: Date;
}

const toVersion = (row: Row): SettingsVersion => ({
  version: row.version,
  document: row.document,
  authorId: row.author_id,
  authorName: row.author_name,
  comment: row.comment,
  createdAt: row.created_at,
});

const COLUMNS = "version, document, author_id, author_name, comment, created_at";

/**
 * The settings changed in nightmill, one version after the other. `nightmill.yaml`
 * wins over them, key by key, and can lock them.
 */
export class SettingsStore {
  readonly #pool: pg.Pool;
  readonly #file: RawConfig;
  readonly #source: string;

  /** `file` is `nightmill.yaml` as written, `source` its name for error messages. */
  constructor(options: { pool: pg.Pool; file: RawConfig; source: string }) {
    this.#pool = options.pool;
    this.#file = options.file;
    this.#source = options.source;
  }

  async latest(): Promise<SettingsVersion | undefined> {
    const { rows } = await this.#pool.query<Row>(
      `select ${COLUMNS} from settings_versions order by version desc limit 1`,
    );
    return rows[0] && toVersion(rows[0]);
  }

  async history(limit = 50): Promise<SettingsVersion[]> {
    const { rows } = await this.#pool.query<Row>(
      `select ${COLUMNS} from settings_versions order by version desc limit $1`,
      [limit],
    );
    return rows.map(toVersion);
  }

  /** The configuration that counts now. */
  async load(): Promise<Settings> {
    const latest = await this.latest();
    const settings = combine(this.#file, latest?.document ?? {}, this.#describe(latest));
    return { ...settings, version: latest?.version ?? 0 };
  }

  /**
   * Stores a setting as `nightmill.yaml` sets it, to change it in nightmill
   * from then on. The file still wins until the setting is removed from it;
   * the value is the same, so nothing changes meanwhile.
   */
  async move(key: string, author: { id?: string; name: string }): Promise<number> {
    if (!isSettingsKey(key)) {
      throw new SettingsError(`\`${key}\` is not a setting that can be stored`, "invalid");
    }
    if (!(key in this.#file)) {
      throw new SettingsError(`${this.#source} does not set \`${key}\``, "invalid");
    }
    const latest = await this.latest();
    return this.write(
      {
        base: latest?.version ?? 0,
        document: { ...latest?.document, [key]: this.#file[key] },
        author,
        comment: `\`${key}\` moved here from ${this.#source}`,
      },
      { moving: key },
    );
  }

  /**
   * Stores `document` as the next version after `base`, the version it was
   * made from. It replaces the stored settings as a whole.
   */
  async write(
    change: {
      base: number;
      document: RawConfig;
      author: { id?: string; name: string };
      comment?: string;
    },
    { moving }: { moving?: string } = {},
  ): Promise<number> {
    const { base, document, author, comment = "" } = change;
    if (this.#locked()) {
      throw new SettingsError(
        `${this.#source} locks the settings (\`settings.locked\`): change them there`,
        "locked",
      );
    }
    const unknown = Object.keys(document).filter((key) => !isSettingsKey(key));
    if (unknown.length > 0) {
      throw new SettingsError(
        `only ${this.#source} can set ${unknown.map((key) => `\`${key}\``).join(", ")}`,
        "invalid",
      );
    }
    const fixed = Object.keys(document).filter((key) => key in this.#file && key !== moving);
    if (fixed.length > 0) {
      throw new SettingsError(
        `${this.#source} sets ${fixed.map((key) => `\`${key}\``).join(", ")}: change it there, or remove it from the file first`,
        "invalid",
      );
    }
    const run = document.run as { isolation?: unknown } | undefined;
    if (run?.isolation !== undefined) {
      // How runs are isolated is part of the security of the host, not a setting of the product.
      throw new SettingsError(`only ${this.#source} can set \`run.isolation\``, "invalid");
    }
    try {
      // What is being moved must count on its own, once it is gone from the file.
      const { [moving ?? ""]: _, ...file } = this.#file;
      combine(moving === undefined ? this.#file : file, document, "the settings");
    } catch (error) {
      throw new SettingsError((error as Error).message, "invalid");
    }
    const version = base + 1;
    try {
      // Versions follow each other without gaps, so one written meanwhile takes this number.
      // The audit log gets it in the same statement.
      const { rowCount } = await this.#pool.query(
        `with stored as (
           insert into settings_versions (version, document, author_id, author_name, comment)
           select $1, $2, $3, $4, $5
           where coalesce((select max(version) from settings_versions), 0) = $6
           returning version
         )
         insert into audit_events (actor_id, actor_name, action, subject, details)
         select $3, $4, 'settings.stored', 'version ' || version, jsonb_build_object('comment', $5::text)
         from stored`,
        [version, JSON.stringify(document), author.id ?? null, author.name, comment, base],
      );
      if (rowCount === 0) throw new Error("conflict");
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== undefined && code !== "23505") throw error;
      throw new SettingsError(
        `the settings changed meanwhile (version ${base} is no longer the latest): load them again`,
        "conflict",
      );
    }
    return version;
  }

  /**
   * Calls `changed` once a version newer than `version` is stored, or a secret
   * set in nightmill changes, checking every `everyMs`. Returns a function that
   * stops it.
   */
  async watch(
    version: number,
    changed: (what: { version: number; secrets: boolean }) => void,
    logger: Logger,
    everyMs = 5000,
  ): Promise<() => void> {
    // Secrets set in nightmill count as well: plugins may have read them already.
    const read = async () => {
      const { rows } = await this.#pool.query<{ version: number | null; secrets: string }>(
        `select (select max(version) from settings_versions) as version,
           (select count(*) || ' ' || coalesce(max(updated_at)::text, '') from secrets) as secrets`,
      );
      return { version: rows[0]?.version ?? 0, secrets: rows[0]?.secrets ?? "" };
    };
    const { secrets } = await read();
    let stopped = false;
    const timer = setInterval(() => {
      read()
        .then((latest) => {
          const different = latest.secrets !== secrets;
          if (!stopped && (latest.version > version || different)) {
            stopped = true;
            clearInterval(timer);
            changed({ version: latest.version, secrets: different });
          }
        })
        .catch((error: Error) => {
          logger.warn("cannot check for new settings", { reason: error.message });
        });
    }, everyMs);
    timer.unref();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  #locked(): boolean {
    const settings = this.#file.settings as { locked?: unknown } | undefined;
    return settings?.locked === true;
  }

  #describe(latest: SettingsVersion | undefined): string {
    return latest === undefined
      ? this.#source
      : `${this.#source} together with the settings of version ${latest.version}`;
  }
}
