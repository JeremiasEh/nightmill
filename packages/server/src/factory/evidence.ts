import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import {
  type Criterion,
  type Feedback,
  pipelineOf,
  type Risk,
  type TicketEvent,
} from "@nightmill/core";
import type { GitMirror } from "@nightmill/git";
import type { Pool } from "pg";
import type { Project } from "./projects.js";

/**
 * Everything that shows how one change came to be and who let it through: a
 * record to keep with the change, for audits. Signed by the instance, so that
 * nobody can change it unnoticed after it left.
 */
export interface Evidence {
  format: "nightmill.evidence/v1";
  generatedAt: string;
  instance: { version: string };
  ticket: {
    id: string;
    externalId: string;
    title: string;
    url: string | null;
    project: string;
    task: string | null;
    status: string;
    createdAt: string;
  };
  /** The change request as last published; null before there is one. */
  change: {
    /** Its id on the code host. */
    id: string;
    url: string;
    sha: string;
    base: string | null;
    branch: string | null;
    related: { name: string; url: string; sha: string }[];
    /** The paths it changes in the project's repository. */
    files: string[];
  } | null;
  /**
   * How the project worked when the ticket's last run started, with the
   * organization's rules applied; as configured when the record was made
   * only for tickets from before nightmill kept it (`recorded: null`).
   */
  policy: Policy & {
    /** When it was recorded: the start of the ticket's last run. */
    recorded: string | null;
    /** Whether an earlier run of the ticket worked under another one. */
    changedDuringTicket: boolean;
  };
  /** The latest rating of the change's risk. */
  risk: Risk | null;
  /** The acceptance criteria as last verified, each with how it is known and its tests. */
  criteria: Criterion[];
  /** Rule breaches of the architecture model the change brought in. */
  breaches: unknown[];
  /** What the reviewing and verifying agents decided. */
  reviews: {
    stage: string;
    attempt: number;
    at: string;
    approved: boolean;
    kind: "review" | "verification" | "check";
    check?: string;
    feedback: string[];
  }[];
  /** What people decided, and what else they did to the ticket. */
  decisions: {
    at: string;
    by: { type: string; name: string };
    stage: string | null;
    action: string;
    feedback: string[];
  }[];
  /** Every run: agents, reviews, tests and deploys. */
  runs: {
    stage: string;
    attempt: number;
    status: string;
    agent: string | null;
    model: string | null;
    /** The model it ran instead of, because that one's provider failed. */
    failoverFrom: string | null;
    /** SHA-256 of the instructions the agent got, to compare prompt versions. */
    instructions: string | null;
    inputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
    startedAt: string | null;
    finishedAt: string | null;
    recordings: string[];
  }[];
  costMicroUsd: number;
}

/** Over the record without it, as canonical JSON. */
export interface Signature {
  algorithm: "ed25519";
  keyId: string;
  value: string;
}

export interface SignedEvidence extends Evidence {
  /** Null where the instance has no key to sign with. */
  signature: Signature | null;
}

/** How a project works for a ticket, as a run starts: what the evidence calls `policy`. */
export interface Policy {
  stages: { name: string; kind: string; gate: string; approvers: string[] }[];
  /** Paths no agent may change. */
  protected: string[];
  /** Repositories only test suites and deploys get, with protected acceptance tests. */
  hiddenRepositories: string[];
  autoApprove: string | null;
  /** What the organization's rules changed in the project, and the exceptions that counted. */
  organization: string[];
  /** SHA-256 of the whole configuration that counted, as canonical JSON. */
  configHash: string;
}

/** The policy a ticket's run works under. */
export function policyOf(project: Pick<Project, "config" | "hidden">, task: string | null): Policy {
  const { stages } = pipelineOf(project.config, task);
  return {
    stages: stages.map((stage) => ({
      name: stage.name,
      kind: stage.kind,
      gate: "gate" in stage ? stage.gate.mode : "none",
      approvers: "gate" in stage ? stage.gate.approvers : [],
    })),
    protected: project.config.protected ?? [],
    hiddenRepositories: (project.hidden ?? []).map(({ name }) => name),
    autoApprove:
      project.config.risk?.autoApprove === undefined
        ? null
        : String(project.config.risk.autoApprove),
    organization: project.config.limited ?? [],
    configHash: createHash("sha256").update(canonicalJson(project.config)).digest("hex"),
  };
}

/** The events that are a person's doing, by their type, with what they did. */
const DECISIONS: Partial<Record<TicketEvent["type"], (event: TicketEvent) => string>> = {
  "gate.decided": (event) => (event.type === "gate.decided" ? event.decision : ""),
  "questions.answered": () => "answered",
  "change.merged": () => "merged",
  "change.closed": () => "closed",
  "ticket.retried": () => "retried",
  "ticket.taken": () => "taken over",
  "ticket.given_back": () => "given back",
  "ticket.cancelled": () => "cancelled",
};

/** Builds the evidence of a ticket; undefined if there is no such ticket in the project. */
export async function readEvidence(
  { pool, mirror, version }: { pool: Pool; mirror: GitMirror; version: string },
  project: Project,
  ticketId: string,
): Promise<Evidence | undefined> {
  const tickets = await pool.query<{
    externalId: string;
    title: string;
    url: string | null;
    task: string | null;
    status: string;
    createdAt: Date;
  }>(
    `select external_id as "externalId", title, external_url as url, task, status::text as status,
       created_at as "createdAt"
     from tickets where id = $1 and project_id = $2`,
    [ticketId, project.id],
  );
  const ticket = tickets.rows[0];
  if (ticket === undefined) return undefined;
  const events = await pool.query<{
    stage: string | null;
    actorType: string;
    actorId: string | null;
    name: string | null;
    payload: { event: TicketEvent; state?: { risk?: Risk }; ignored?: string };
    at: Date;
  }>(
    `select e.stage, e.actor_type as "actorType", e.actor_id as "actorId",
       u.display_name as name, e.payload, e.created_at as at
     from ticket_events e
     left join users u on e.actor_type = 'user' and u.id::text = e.actor_id
     where e.ticket_id = $1 order by e.id`,
    [ticketId],
  );
  const runs = await pool.query<{
    stage: string;
    attempt: number;
    status: string;
    agent: string | null;
    model: string | null;
    instructions: string | null;
    inputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
    startedAt: Date | null;
    finishedAt: Date | null;
    recordings: { path: string }[] | null;
    policy: Policy | null;
    createdAt: Date;
    failoverFrom: string | null;
  }>(
    `select stage, attempt, status::text as status, agent_runtime as agent, model, policy,
       failover_from as "failoverFrom",
       created_at as "createdAt",
       input->>'instructions' as instructions, input_tokens::float8 as "inputTokens",
       output_tokens::float8 as "outputTokens", cost_microusd::float8 as "costMicroUsd",
       started_at as "startedAt", finished_at as "finishedAt", recordings
     from runs where ticket_id = $1 order by created_at, attempt`,
    [ticketId],
  );

  const counted = events.rows.filter(({ payload }) => payload.ignored === undefined);
  let risk: Risk | null = null;
  let criteria: Criterion[] = [];
  let breaches: unknown[] = [];
  let published: Extract<TicketEvent, { type: "change.published" }>["change"];
  const reviews: Evidence["reviews"] = [];
  const decisions: Evidence["decisions"] = [];
  for (const { payload, stage, actorType, actorId, name, at } of counted) {
    const { event } = payload;
    if (payload.state?.risk !== undefined) risk = payload.state.risk;
    if (event.type === "change.published") {
      if (event.change !== undefined) published = event.change;
      if (event.breaches !== undefined) breaches = event.breaches;
    }
    if (event.type === "run.succeeded" && event.review !== undefined) {
      const { review } = event;
      if (review.criteria !== undefined) criteria = review.criteria;
      reviews.push({
        stage: event.stage,
        attempt: event.attempt,
        at: at.toISOString(),
        approved: review.approved,
        kind: review.verification ? "verification" : review.check ? "check" : "review",
        ...(review.check !== undefined && { check: review.check }),
        feedback: bodies(review.feedback),
      });
    }
    const action = DECISIONS[event.type]?.(event);
    if (action !== undefined) {
      decisions.push({
        at: at.toISOString(),
        by: { type: actorType, name: name ?? actorId ?? actorType },
        stage,
        action,
        feedback:
          "feedback" in event
            ? bodies(event.feedback)
            : "answers" in event
              ? bodies(event.answers)
              : [],
      });
    }
  }

  let change: Evidence["change"] = null;
  if (published !== undefined) {
    const base = published.base ?? null;
    const files =
      base === null
        ? []
        : await mirror.changedPaths(project.repo, base, published.sha).catch(() => []);
    change = {
      id: published.id,
      url: published.url,
      sha: published.sha,
      base,
      branch: published.branch ?? null,
      related: (published.related ?? []).map(({ name, url, sha }) => ({ name, url, sha })),
      files: [...files].sort(),
    };
  }

  const kept = runs.rows.filter(({ policy }) => policy !== null);
  const last = kept.at(-1);
  const policy: Evidence["policy"] =
    last?.policy == null
      ? { ...policyOf(project, ticket.task), recorded: null, changedDuringTicket: false }
      : {
          ...last.policy,
          recorded: last.createdAt.toISOString(),
          changedDuringTicket: kept.some(
            ({ policy: each }) => each?.configHash !== last.policy?.configHash,
          ),
        };
  const runRows = runs.rows.map((run) => ({
    stage: run.stage,
    attempt: run.attempt,
    status: run.status,
    agent: run.agent,
    model: run.model,
    failoverFrom: run.failoverFrom,
    instructions:
      run.instructions === null
        ? null
        : createHash("sha256").update(run.instructions).digest("hex"),
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    costMicroUsd: run.costMicroUsd,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    recordings: (run.recordings ?? []).map(({ path }) => path),
  }));
  return {
    format: "nightmill.evidence/v1",
    generatedAt: new Date().toISOString(),
    instance: { version },
    ticket: {
      id: ticketId,
      externalId: ticket.externalId,
      title: ticket.title,
      url: ticket.url,
      project: project.slug,
      task: ticket.task,
      status: ticket.status,
      createdAt: ticket.createdAt.toISOString(),
    },
    change,
    policy,
    risk,
    criteria,
    breaches,
    reviews,
    decisions,
    runs: runRows,
    costMicroUsd: runRows.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0),
  };
}

function bodies(feedback: readonly Feedback[] | undefined): string[] {
  return (feedback ?? []).map(({ body }) => body);
}

/** JSON with the keys of every object sorted, and no spaces: the same bytes for the same record. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** The instance's key for signing evidence, from 32 bytes of seed. */
export class EvidenceSigner {
  readonly #key: KeyObject;
  readonly publicKey: string;
  readonly keyId: string;

  constructor(seed: Buffer) {
    if (seed.length !== 32) throw new Error("an Ed25519 seed has 32 bytes");
    // PKCS #8 for an Ed25519 key is a fixed prefix and the seed.
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    this.#key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const pub = createPublicKey(this.#key);
    this.publicKey = pub.export({ format: "pem", type: "spki" }).toString();
    const spki = pub.export({ format: "der", type: "spki" });
    this.keyId = createHash("sha256").update(spki).digest("hex").slice(0, 16);
  }

  /** The record with its signature: evidence, or the head of the audit log. */
  sign<T extends object>(record: T): T & { signature: Signature } {
    const value = sign(null, Buffer.from(canonicalJson(record)), this.#key).toString("base64");
    return { ...record, signature: { algorithm: "ed25519", keyId: this.keyId, value } };
  }
}

/** Whether `signed` is unchanged since `publicKey` (PEM) signed it. */
export function verifyEvidence<T extends { signature: Signature | null }>(
  signed: T,
  publicKey: string,
): boolean {
  const { signature, ...evidence } = signed;
  if (signature === null || signature.algorithm !== "ed25519") return false;
  return verify(
    null,
    Buffer.from(canonicalJson(evidence)),
    createPublicKey(publicKey),
    Buffer.from(signature.value, "base64"),
  );
}

/** Code hosts take comments up to some size; GitHub's is 65,536 characters. */
const MOST_IN_COMMENT = 60_000;

/**
 * The evidence package as a comment on the change request: what matters at a
 * glance, and the signed record itself, which `nightmill evidence --check`
 * takes as it is.
 */
export function evidenceComment(signed: SignedEvidence, ticketUrl?: string): string {
  const { ticket, risk, criteria, reviews, decisions, runs, signature } = signed;
  const met = criteria.filter(({ met }) => met === "yes").length;
  const models = [...new Set(runs.flatMap(({ model }) => (model === null ? [] : [model])))];
  const decided = decisions.map(
    ({ action, by, at }) =>
      `${action} by ${plain(by.name)} (${at.slice(0, 16).replace("T", " ")} UTC)`,
  );
  const lines = [
    "## nightmill evidence",
    "",
    `- **Ticket:** ${plain(ticket.externalId)}: ${plain(ticket.title)}`,
    `- **Risk:** ${risk === null ? "not rated" : risk.level}`,
    `- **Acceptance criteria:** ${criteria.length === 0 ? "none verified" : `${met} of ${criteria.length} met`}`,
    `- **Agent reviews:** ${reviews.length === 0 ? "none" : `${reviews.filter(({ approved }) => approved).length} of ${reviews.length} approved`}`,
    `- **Decisions:** ${decided.length === 0 ? "none by people" : decided.join("; ")}`,
    `- **Runs:** ${runs.length}${models.length > 0 ? `, with ${models.map((model) => `\`${model.replace(/`/g, "")}\``).join(", ")}` : ""}; $${(signed.costMicroUsd / 1e6).toFixed(2)}`,
    "",
    signature === null
      ? "Not signed: the instance has no secrets key."
      : `Signed with Ed25519, key \`${signature.keyId}\`. Save the JSON below as a file, and \`nightmill evidence --check <file>\` tells whether it is unchanged since.`,
  ];
  const json = JSON.stringify(signed, null, 2);
  if (json.length > MOST_IN_COMMENT) {
    lines.push(
      "",
      `The package is too large for a comment${ticketUrl === undefined ? "" : `: download it from ${ticketUrl}`}.`,
    );
  } else {
    // A fence longer than any run of backticks in the record, so that nothing in it ends the block.
    const fence = "`".repeat(
      Math.max(3, ...[...json.matchAll(/`+/g)].map(([run]) => run.length + 1)),
    );
    lines.push(
      "",
      "<details><summary>Evidence package (JSON)</summary>",
      "",
      `${fence}json`,
      json,
      fence,
      "",
      "</details>",
    );
  }
  return lines.join("\n");
}

/** Text that is shown as it is: no formatting, links or mentions. */
function plain(text: string): string {
  return text
    .replace(/[\\`*_[\]<>#|~]/g, (character) => `\\${character}`)
    .replace(/@/g, "@\u200b")
    .replace(/\s+/g, " ");
}
