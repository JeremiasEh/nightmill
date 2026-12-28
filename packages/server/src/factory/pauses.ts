import type { Pool } from "pg";

/** For so long after a pause, a host is looked at less often. */
export const CAREFUL_MS = 60 * 60_000;

/**
 * Code hosts and trackers that said nightmill asks too often, and until
 * when: every server leaves them alone till then, and looks at them less
 * often for an hour after.
 */
export class HostPauses {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async pause(host: string, until: Date): Promise<void> {
    await this.#pool.query(
      `insert into host_pauses (host, until) values ($1, $2)
       on conflict (host) do update set
         since = case when host_pauses.until < now() then now() else host_pauses.since end,
         until = greatest(host_pauses.until, excluded.until)`,
      [host, until],
    );
  }

  /** Of these hosts, those paused now, and those paused within the last hour. */
  async read(
    hosts: readonly string[],
  ): Promise<{ paused: Map<string, Date>; careful: Set<string> }> {
    const paused = new Map<string, Date>();
    const careful = new Set<string>();
    if (hosts.length === 0) return { paused, careful };
    const { rows } = await this.#pool.query<{ host: string; until: Date; now: Date }>(
      `select host, until, now() as now from host_pauses
       where host = any($1) and until > now() - $2 * interval '1 millisecond'`,
      [[...new Set(hosts)], CAREFUL_MS],
    );
    for (const { host, until, now } of rows) {
      if (until > now) paused.set(host, until);
      careful.add(host);
    }
    return { paused, careful };
  }

  /** All paused now, for the metrics. */
  async current(): Promise<{ host: string; until: Date }[]> {
    const { rows } = await this.#pool.query<{ host: string; until: Date }>(
      "select host, until from host_pauses where until > now() order by host",
    );
    return rows;
  }
}
