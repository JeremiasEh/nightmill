/**
 * What the command line reads of nightmill's API: the parts of the views in
 * `packages/server/src/api/types.ts` it uses, so that it needs nothing else.
 */

export interface SessionView {
  user: { email: string; name: string };
  role: string;
  roles: string[];
}

export interface TicketView {
  id: string;
  project: string;
  externalId: string;
  url: string | null;
  title: string;
  status: string;
  stage: string | null;
  environment: string | null;
  phase: string | null;
  attempt: number;
  reason: string | null;
  change: { url: string; sha: string; branch?: string } | null;
  risk: { level: string } | null;
  summary: string | null;
  /** In `question`: what the agent asks before it works. */
  questions?: { question: string; options: string[]; assumption?: string }[] | null;
  since: string;
  costMicroUsd: number;
}

/** Work an agent noticed on a ticket but left alone. */
export interface FollowUpView {
  id: string;
  title: string;
  body: string;
  project: string;
  ticketId: string;
  ticket: string;
  mayStart: boolean;
}

export interface TaskView {
  project: string;
  name: string;
  description: string | null;
  /** What starts it, in words. */
  trigger: string;
  next: string | null;
  startable: boolean;
  problem: string | null;
  busy: boolean;
  last: { id: string; externalId: string; status: string; createdAt: string } | null;
}

export interface RunView {
  id: string;
  stage: string;
  attempt: number;
  status: string;
  agent: string | null;
  model: string | null;
  costMicroUsd: number;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TicketDetailView extends TicketView {
  /** Set if its merged change failed afterwards. */
  failure?: {
    source: "revert" | "person";
    reason: string;
    at: string;
    dismissed: { by: string | null; at: string } | null;
  } | null;
  runs: RunView[];
  history: {
    at: string;
    actor: { type: string; name: string };
    stage: string | null;
    event: { type: string; reason?: string; comment?: string };
    ignored?: string;
  }[];
}

export type LogEntry = { at: string } & (
  | { kind: "message"; text: string }
  | { kind: "tool"; name: string; input: string }
  | { kind: "result"; outcome: string; text: string }
  | { kind: "output"; stream: "stdout" | "stderr" | "nightmill"; text: string }
);

export interface RunLogView {
  entries: LogEntry[];
  start: number;
  next: number;
  more: boolean;
  ended: boolean;
  deleted: boolean;
}

export interface ChangesView {
  sha: string;
  url: string | null;
  files: {
    path: string;
    from: string | null;
    added: number;
    deleted: number;
    removed: boolean;
    binary: boolean;
    quiet: string | null;
    risks: { level: string; text: string }[];
  }[];
  related: {
    name: string;
    url: string;
    files: { path: string; added: number; deleted: number; removed: boolean }[];
  }[];
}

export interface DeliveryWeek {
  week: string;
  merged: number;
  leadTimeHours: { median: number | null; p85: number | null };
  autonomous: number;
  interventions: number;
  rework: number;
  /** Of those merged: failed afterwards, reverted or reported. */
  failures: number;
  costMicroUsd: number;
  alerts: number;
}

export interface DeliveryView {
  scopes: { kind: "all" | "group" | "project"; name: string; weeks: DeliveryWeek[] }[];
}

export interface AutonomyView {
  level: "none" | "earned" | "tightened";
  since: string | null;
  reason: string | null;
  record: { merged: number; failures: number; rework: number; window: number };
  rules: { failureRate: number | null; reworkRate: number | null; window: number };
  suggestion: string | null;
}

export interface ProjectView {
  slug: string;
  removed: boolean;
  autonomy?: AutonomyView | null;
}

export interface ReadinessView {
  score: number;
  level: "ready" | "partly" | "not-ready";
  findings: { key: string; title: string; ok: boolean; detail: string; advice: string | null }[];
  commit: string;
}
