import type { Pool } from "pg";

/**
 * When periodic work was last done, on whichever server: so that several
 * servers together look at a project as often as one would.
 */
export class FactoryMarks {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  /** The times of these marks, in milliseconds; missing ones are not there. */
  async read(keys: readonly string[]): Promise<Map<string, number>> {
    if (keys.length === 0) return new Map();
    const { rows } = await this.#pool.query<{ key: string; at: Date }>(
      "select key, at from factory_marks where key = any($1)",
      [[...keys]],
    );
    return new Map(rows.map(({ key, at }) => [key, at.getTime()]));
  }

  async set(key: string, at = Date.now()): Promise<void> {
    await this.#pool.query(
      `insert into factory_marks (key, at) values ($1, $2)
       on conflict (key) do update set at = greatest(factory_marks.at, excluded.at)`,
      [key, new Date(at)],
    );
  }

  /**
   * Takes the work for this server if no server did it in the last `everyMs`:
   * true for exactly one of several that ask at once.
   */
  async claim(key: string, everyMs: number, now = Date.now()): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `insert into factory_marks (key, at) values ($1, $2)
       on conflict (key) do update set at = excluded.at
         where factory_marks.at <= excluded.at - $3 * interval '1 millisecond'`,
      [key, new Date(now), everyMs],
    );
    return rowCount === 1;
  }
}
