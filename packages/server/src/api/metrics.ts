import type { Pool } from "pg";

/** Labels as Prometheus writes them: backslash, quote and newline escaped. */
const label = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");

type Labels = Readonly<Record<string, string>>;

/** Prometheus' text format, version 0.0.4. */
export class Exposition {
  readonly #lines: string[] = [];

  family(name: string, type: "counter" | "gauge" | "histogram" | "summary", help: string): this {
    this.#lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    return this;
  }

  sample(name: string, labels: Labels, value: number): this {
    const pairs = Object.entries(labels).map(([key, text]) => `${key}="${label(text)}"`);
    const shown = Number.isFinite(value) ? String(value) : value > 0 ? "+Inf" : "NaN";
    this.#lines.push(`${name}${pairs.length > 0 ? `{${pairs.join(",")}}` : ""} ${shown}`);
    return this;
  }

  toString(): string {
    return `${this.#lines.join("\n")}\n`;
  }
}

/** Upper bounds of the request duration histogram, in seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** What the API answered, counted in the process. */
export class HttpMetrics {
  readonly #requests = new Map<string, { labels: Labels; count: number }>();
  readonly #durations = new Map<
    string,
    { labels: Labels; buckets: number[]; sum: number; count: number }
  >();

  observe(method: string, route: string, status: number, seconds: number): void {
    const labels = { method, route, status: String(status) };
    const key = JSON.stringify(labels);
    const counted = this.#requests.get(key) ?? { labels, count: 0 };
    counted.count++;
    this.#requests.set(key, counted);
    const timed = { method, route };
    const timedKey = JSON.stringify(timed);
    const duration = this.#durations.get(timedKey) ?? {
      labels: timed,
      buckets: BUCKETS.map(() => 0),
      sum: 0,
      count: 0,
    };
    BUCKETS.forEach((bound, index) => {
      if (seconds <= bound) duration.buckets[index] = (duration.buckets[index] ?? 0) + 1;
    });
    duration.sum += seconds;
    duration.count++;
    this.#durations.set(timedKey, duration);
  }

  write(out: Exposition): void {
    out.family(
      "nightmill_http_requests_total",
      "counter",
      "API requests answered, by route and status.",
    );
    for (const { labels, count } of this.#requests.values()) {
      out.sample("nightmill_http_requests_total", labels, count);
    }
    out.family(
      "nightmill_http_request_duration_seconds",
      "histogram",
      "How long API requests took.",
    );
    for (const { labels, buckets, sum, count } of this.#durations.values()) {
      BUCKETS.forEach((bound, index) => {
        out.sample(
          "nightmill_http_request_duration_seconds_bucket",
          { ...labels, le: String(bound) },
          buckets[index] ?? 0,
        );
      });
      out.sample(
        "nightmill_http_request_duration_seconds_bucket",
        { ...labels, le: "+Inf" },
        count,
      );
      out.sample("nightmill_http_request_duration_seconds_sum", labels, sum);
      out.sample("nightmill_http_request_duration_seconds_count", labels, count);
    }
  }
}

/**
 * Everything a Prometheus scrape gets: tickets, runs, cost and tokens from
 * the database, as of now and for the organizations the caller sees, and
 * the process' own numbers.
 */
export async function readMetrics(
  pool: Pool,
  orgIds: readonly string[],
  {
    http,
    version,
    auditForwarding,
    push,
  }: {
    http: HttpMetrics;
    version: string;
    /** Push messages to people's browsers since the start, when they are on. */
    push?: { sent: number; failed: number };
    /** Where the audit log goes, and how far each got. */
    auditForwarding?: { name: string; behind: number; error: string | null }[];
  },
): Promise<string> {
  const out = new Exposition();
  out.family("nightmill_build_info", "gauge", "Always 1; the version is a label.");
  out.sample("nightmill_build_info", { version }, 1);
  if (push !== undefined) {
    out.family(
      "nightmill_push_messages_total",
      "counter",
      "Push messages to people's browsers and phones since the start, by whether they were sent.",
    );
    out.sample("nightmill_push_messages_total", { outcome: "sent" }, push.sent);
    out.sample("nightmill_push_messages_total", { outcome: "failed" }, push.failed);
  }
  if (auditForwarding !== undefined && auditForwarding.length > 0) {
    out.family(
      "nightmill_audit_forward_behind",
      "gauge",
      "Audit entries a target of audit.forward has yet to get.",
    );
    for (const target of auditForwarding) {
      out.sample("nightmill_audit_forward_behind", { target: target.name }, target.behind);
    }
    out.family(
      "nightmill_audit_forward_failing",
      "gauge",
      "1 while the last try to send to a target of audit.forward failed.",
    );
    for (const target of auditForwarding) {
      out.sample("nightmill_audit_forward_failing", { target: target.name }, target.error ? 1 : 0);
    }
  }

  const tickets = await pool.query<{ project: string; status: string; count: string }>(
    `select p.slug as project, t.status, count(*) as count
     from tickets t join projects p on p.id = t.project_id
     where t.org_id = any($1) group by p.slug, t.status order by 1, 2`,
    [orgIds],
  );
  out.family("nightmill_tickets", "gauge", "Tickets by project and status.");
  for (const { project, status, count } of tickets.rows) {
    out.sample("nightmill_tickets", { project, status }, Number(count));
  }

  const runs = await pool.query<{
    project: string;
    stage: string;
    model: string | null;
    status: string;
    count: string;
    inputTokens: string;
    outputTokens: string;
    costMicroUsd: string;
    seconds: number | null;
    timed: string;
  }>(
    `select p.slug as project, r.stage, r.model, r.status, count(*) as count,
       sum(r.input_tokens) as "inputTokens", sum(r.output_tokens) as "outputTokens",
       sum(r.cost_microusd) as "costMicroUsd",
       sum(extract(epoch from r.finished_at - r.started_at))::float8 as seconds,
       count(r.finished_at - r.started_at) as timed
     from runs r join tickets t on t.id = r.ticket_id join projects p on p.id = t.project_id
     where r.org_id = any($1) group by p.slug, r.stage, r.model, r.status order by 1, 2, 3, 4`,
    [orgIds],
  );
  const finished = new Set(["succeeded", "failed", "cancelled"]);
  out.family("nightmill_runs_total", "counter", "Finished runs of agents and commands.");
  for (const row of runs.rows) {
    if (!finished.has(row.status)) continue;
    const labels = {
      project: row.project,
      stage: row.stage,
      model: row.model ?? "",
      status: row.status,
    };
    out.sample("nightmill_runs_total", labels, Number(row.count));
  }
  const failovers = await pool.query<{ project: string; from: string; to: string; count: string }>(
    `select p.slug as project, r.failover_from as "from", r.model as "to", count(*) as count
     from runs r join tickets t on t.id = r.ticket_id join projects p on p.id = t.project_id
     where r.org_id = any($1) and r.failover_from is not null
     group by p.slug, r.failover_from, r.model order by 1, 2, 3`,
    [orgIds],
  );
  out.family(
    "nightmill_model_failovers_total",
    "counter",
    "Runs that went on with another model because their model's provider failed.",
  );
  for (const row of failovers.rows) {
    out.sample(
      "nightmill_model_failovers_total",
      { project: row.project, from: row.from, to: row.to ?? "" },
      Number(row.count),
    );
  }
  const failures = await pool.query<{ project: string; source: string; count: string }>(
    `select p.slug as project, f.source, count(*) as count
     from change_failures f join tickets t on t.id = f.ticket_id join projects p on p.id = t.project_id
     where f.org_id = any($1) and f.dismissed_at is null
     group by p.slug, f.source order by 1, 2`,
    [orgIds],
  );
  out.family(
    "nightmill_change_failures_total",
    "counter",
    "Merged changes that failed afterwards: reverted, or reported by a person.",
  );
  for (const row of failures.rows) {
    out.sample(
      "nightmill_change_failures_total",
      { project: row.project, source: row.source },
      Number(row.count),
    );
  }
  const tightened = await pool.query<{ project: string }>(
    `select p.slug as project from project_autonomy a join projects p on p.id = a.project_id
     where a.org_id = any($1) and a.tightened_at is not null order by 1`,
    [orgIds],
  );
  out.family(
    "nightmill_project_autonomy_tightened",
    "gauge",
    "1 while nightmill has tightened a project's autonomy for its failures or rework.",
  );
  for (const row of tightened.rows) {
    out.sample("nightmill_project_autonomy_tightened", { project: row.project }, 1);
  }
  // Of the whole installation: hosts and servers are not an organization's.
  const pauses = await pool.query<{ host: string; seconds: number }>(
    `select host, extract(epoch from until - now())::int as seconds from host_pauses
     where until > now() order by host`,
  );
  out.family(
    "nightmill_host_paused_seconds",
    "gauge",
    "Seconds until nightmill asks a code host or tracker again that said it asks too often.",
  );
  for (const row of pauses.rows) {
    out.sample("nightmill_host_paused_seconds", { host: row.host }, row.seconds);
  }
  const workers = await pool.query<{ instance: string; count: string }>(
    `select instance, count(*) as count from server_workers
     where heartbeat_at > now() - interval '2 minutes' group by 1 order by 1`,
  );
  out.family(
    "nightmill_server_workers",
    "gauge",
    "Job workers of each server process that gave a sign of life in the last two minutes.",
  );
  for (const row of workers.rows) {
    out.sample("nightmill_server_workers", { instance: row.instance }, Number(row.count));
  }
  out.family("nightmill_runs_active", "gauge", "Runs waiting for a slot or going on.");
  for (const row of runs.rows) {
    if (finished.has(row.status)) continue;
    out.sample(
      "nightmill_runs_active",
      { project: row.project, stage: row.stage, status: row.status },
      Number(row.count),
    );
  }
  const byModel = new Map<
    string,
    { labels: Labels; input: number; output: number; cost: number }
  >();
  const byStage = new Map<string, { labels: Labels; seconds: number; count: number }>();
  for (const row of runs.rows) {
    const modelLabels = { project: row.project, model: row.model ?? "" };
    const modelKey = JSON.stringify(modelLabels);
    const usage = byModel.get(modelKey) ?? { labels: modelLabels, input: 0, output: 0, cost: 0 };
    usage.input += Number(row.inputTokens);
    usage.output += Number(row.outputTokens);
    usage.cost += Number(row.costMicroUsd);
    byModel.set(modelKey, usage);
    if (finished.has(row.status) && Number(row.timed) > 0) {
      const stageLabels = { project: row.project, stage: row.stage };
      const stageKey = JSON.stringify(stageLabels);
      const time = byStage.get(stageKey) ?? { labels: stageLabels, seconds: 0, count: 0 };
      time.seconds += row.seconds ?? 0;
      time.count += Number(row.timed);
      byStage.set(stageKey, time);
    }
  }
  out.family("nightmill_model_tokens_total", "counter", "Tokens the models read and wrote.");
  for (const { labels, input, output } of byModel.values()) {
    out.sample("nightmill_model_tokens_total", { ...labels, direction: "input" }, input);
    out.sample("nightmill_model_tokens_total", { ...labels, direction: "output" }, output);
  }
  out.family("nightmill_model_cost_usd_total", "counter", "What the models cost, in US dollars.");
  for (const { labels, cost } of byModel.values()) {
    out.sample("nightmill_model_cost_usd_total", labels, cost / 1_000_000);
  }
  out.family("nightmill_run_duration_seconds", "summary", "How long finished runs took.");
  for (const { labels, seconds, count } of byStage.values()) {
    out.sample("nightmill_run_duration_seconds_sum", labels, seconds);
    out.sample("nightmill_run_duration_seconds_count", labels, count);
  }

  http.write(out);
  const memory = process.memoryUsage();
  out.family("nightmill_process_resident_memory_bytes", "gauge", "Memory the server holds.");
  out.sample("nightmill_process_resident_memory_bytes", {}, memory.rss);
  out.family("nightmill_process_uptime_seconds", "gauge", "Since the server started.");
  out.sample("nightmill_process_uptime_seconds", {}, Math.round(process.uptime()));
  return out.toString();
}
