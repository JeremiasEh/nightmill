import { isDeepStrictEqual } from "node:util";
import type { Logger } from "@nightmill/sdk";
import type pg from "pg";
import {
  type InstanceConfig,
  isSettingsKey,
  parseInstanceConfig,
  type RawConfig,
  RENAMED_SETTINGS,
  SETTINGS_KEYS,
  type SettingsKey,
  withNewNames,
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
  /** `settings.fromFile`: what `nightmill.yaml` sets counts, key by key (configuration as code). */
  fromFile: boolean;
  sources: Record<SettingsKey, SettingSource>;
  /** The stored settings that count, those the file does not set. */
  stored: RawConfig;
  /** Keys `nightmill.yaml` sets differently from nightmill, which does not read them. */
  ignored: SettingsKey[];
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

/** Whether the settings `nightmill.yaml` sets count: `settings.fromFile`, or `settings.locked`. */
export function settingsFromFile(file: RawConfig): boolean {
  const settings = file.settings as { fromFile?: unknown; locked?: unknown } | undefined;
  return settings?.fromFile === true || settings?.locked === true;
}

/** `run.isolation` of `nightmill.yaml`: how runs are isolated belongs to the host, so only the file sets it. */
function isolationOf(file: RawConfig): unknown {
  return (file.run as { isolation?: unknown } | undefined)?.isolation;
}

/** What nightmill stores of a setting of `nightmill.yaml`: `run` without its isolation. */
function storable(key: SettingsKey, value: unknown): unknown {
  if (key !== "run" || typeof value !== "object" || value === null) return value;
  const { isolation: _, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/**
 * The configuration that counts: the stored settings, together with what only
 * `nightmill.yaml` sets, such as the database. With `settings.fromFile`, each
 * setting the file sets counts instead of the stored one. Throws if the two
 * together are not valid.
 */
export function combine(file: RawConfig, stored: RawConfig, source: string): Settings {
  const fromFile = settingsFromFile(file);
  const merged: RawConfig = withoutSettings(file);
  const sources = {} as Record<SettingsKey, SettingSource>;
  const counted: RawConfig = {};
  const ignored: SettingsKey[] = [];
  for (const key of SETTINGS_KEYS) {
    if (fromFile && key in file) {
      sources[key] = "file";
      merged[key] = file[key];
    } else if (key in stored) {
      sources[key] = "store";
      merged[key] = stored[key];
      counted[key] = stored[key];
      const own = storable(key, file[key]);
      if (key in file && own !== undefined && !isDeepStrictEqual(own, stored[key])) {
        ignored.push(key);
      }
    } else {
      sources[key] = "default";
    }
  }
  const isolation = isolationOf(file);
  if (isolation !== undefined) {
    merged.run = { ...(merged.run as RawConfig | undefined), isolation };
  }
  const config = parseInstanceConfig(merged, source);
  return {
    config,
    version: 0,
    locked: config.settings.locked,
    fromFile,
    sources,
    stored: counted,
    ignored,
  };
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
  // Versions stored before a setting was renamed have its old name.
  document: withNewNames(row.document),
  authorId: row.author_id,
  authorName: row.author_name,
  comment: row.comment,
  createdAt: row.created_at,
});

const COLUMNS = "version, document, author_id, author_name, comment, created_at";

/**
 * The settings changed in nightmill, one version after the other. With
 * `settings.fromFile`, `nightmill.yaml` wins over them key by key, and
 * `settings.locked` refuses every change.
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

  /**
   * Stores the settings `nightmill.yaml` sets that nightmill never stored, such
   * as those of an installation from before 0.6, so that they stay as they are
   * and are changed in nightmill from then on. Not with `settings.fromFile`.
   * Returns the keys stored.
   */
  async adopt(): Promise<SettingsKey[]> {
    if (settingsFromFile(this.#file)) return [];
    const candidates = SETTINGS_KEYS.filter(
      (key) => key in this.#file && storable(key, this.#file[key]) !== undefined,
    );
    if (candidates.length === 0) return [];
    // Under its old name, a renamed setting was stored too.
    const oldNames = candidates.map(
      (key) => Object.entries(RENAMED_SETTINGS).find(([, now]) => now === key)?.[0] ?? null,
    );
    const { rows } = await this.#pool.query<{ key: SettingsKey }>(
      `select key from unnest($1::text[], $2::text[]) as names(key, old)
       where not exists (select 1 from settings_versions
                         where document ? key or (old is not null and document ? old))`,
      [candidates, oldNames],
    );
    const keys = rows.map((row) => row.key);
    if (keys.length === 0) return [];
    const latest = await this.latest();
    const document: RawConfig = { ...latest?.document };
    for (const key of keys) document[key] = storable(key, this.#file[key]);
    await this.write({
      base: latest?.version ?? 0,
      document,
      author: { name: this.#source },
      comment: `${keys.map((key) => `\`${key}\``).join(", ")} taken from ${this.#source}`,
    });
    return keys;
  }

  /** The configuration `document` would make, without storing it; throws if it is not valid. */
  preview(document: RawConfig): InstanceConfig {
    try {
      return combine(this.#file, document, "the settings").config;
    } catch (error) {
      throw new SettingsError((error as Error).message, "invalid");
    }
  }

  /** What nightmill adds to the configuration it reads, such as the stage packs' stages. */
  extend: ((config: InstanceConfig) => InstanceConfig) | undefined;

  /** The configuration that counts now. */
  async load(): Promise<Settings> {
    const latest = await this.latest();
    const settings = combine(this.#file, latest?.document ?? {}, this.#describe(latest));
    const config = this.extend === undefined ? settings.config : this.extend(settings.config);
    return { ...settings, config, version: latest?.version ?? 0 };
  }

  /**
   * Stores a setting as `nightmill.yaml` sets it, to change it in nightmill
   * from then on. The file still wins until the setting is removed from it;
   * the value is the same, so nothing changes meanwhile.
   */
  async move(given: string, author: { id?: string; name: string }): Promise<number> {
    const key = RENAMED_SETTINGS[given] ?? given;
    if (!isSettingsKey(key)) {
      throw new SettingsError(`\`${key}\` is not a setting that can be stored`, "invalid");
    }
    if (!(key in this.#file)) {
      throw new SettingsError(`${this.#source} does not set \`${key}\``, "invalid");
    }
    const value = storable(key, this.#file[key]);
    if (value === undefined) {
      throw new SettingsError(`only ${this.#source} sets \`${key}.isolation\``, "invalid");
    }
    const latest = await this.latest();
    return this.write(
      {
        base: latest?.version ?? 0,
        document: { ...latest?.document, [key]: value },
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
    const { base, author, comment = "" } = change;
    let document: RawConfig;
    try {
      document = withNewNames(change.document);
    } catch (error) {
      throw new SettingsError((error as Error).message, "invalid");
    }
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
    const fixed = settingsFromFile(this.#file)
      ? Object.keys(document).filter((key) => key in this.#file && key !== moving)
      : [];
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
