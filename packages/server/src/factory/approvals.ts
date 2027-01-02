/**
 * `external` stages that ask Jira or ServiceNow: nightmill opens an issue or a
 * change request, and looks at it until it is approved or rejected. Only to
 * the address the administrator gave, over HTTPS, without redirects; errors
 * name the host only.
 */
import type { ExternalSystem } from "@nightmill/core";
import type { Secret } from "@nightmill/sdk";
import type { ExternalRequest } from "./external.js";

type Jira = Extract<ExternalSystem, { kind: "jira" }>;
type ServiceNow = Extract<ExternalSystem, { kind: "servicenow" }>;

/** What nightmill opened: its id there, and its page. */
export interface Opened {
  ref: string;
  url: string;
  /** Such as `CAB-12` or `CHG0030012`. */
  label: string;
}

/** Where it stands: no outcome while it waits. */
export interface Looked {
  outcome?: "approved" | "rejected";
  comment?: string;
  by?: string;
}

export class ApprovalError extends Error {
  constructor(
    message: string,
    /** It will not get better by asking again, such as a record that is gone. */
    readonly final = false,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

async function call(
  fetcher: typeof fetch,
  base: string,
  path: string,
  authorization: string,
  init: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  const url = new URL(path, `${base}/`);
  if (url.protocol !== "https:") throw new ApprovalError("the address must start with https://");
  let response: Response;
  try {
    response = await fetcher(url, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        authorization,
        "user-agent": "nightmill",
        ...(init.body !== undefined && { "content-type": "application/json" }),
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ApprovalError(`${url.host} could not be reached: ${reason}`);
  }
  if (!response.ok) {
    throw new ApprovalError(
      `${url.host} answered ${response.status}${response.status === 401 || response.status === 403 ? ": check the secret and the account" : ""}`,
      response.status === 404,
    );
  }
  return response.json().catch(() => {
    throw new ApprovalError(`${url.host} did not answer with JSON`);
  });
}

const basic = (user: string, secret: Secret) =>
  `Basic ${Buffer.from(`${user}:${secret.reveal()}`).toString("base64")}`;
const bearer = (secret: Secret) => `Bearer ${secret.reveal()}`;

/** What people there read about the change. */
export function describe(request: ExternalRequest): { title: string; text: string } {
  const { ticket, change } = request;
  return {
    title: `${ticket.key}: ${ticket.title}`.slice(0, 250),
    text: [
      `nightmill asks for approval at the stage "${request.stage}" of ${request.project}.`,
      "",
      `Ticket: ${ticket.url ?? ticket.key}`,
      `In nightmill: ${ticket.link}`,
      `Change: ${change.pullRequest ?? change.branch}${change.commit ? ` (${change.commit.slice(0, 12)})` : ""}`,
      `Answer by: ${request.answer.by}`,
    ].join("\n"),
  };
}

const lower = (names: string[]) => new Set(names.map((name) => name.toLowerCase()));

export const jiraApproval = {
  async open(system: Jira, secret: Secret, request: ExternalRequest, fetcher = fetch) {
    const auth = system.email === undefined ? bearer(secret) : basic(system.email, secret);
    const { title, text } = describe(request);
    const created = (await call(fetcher, system.url, "rest/api/2/issue", auth, {
      method: "POST",
      body: {
        fields: {
          ...system.fields,
          project: { key: system.project },
          issuetype: { name: system.issueType },
          summary: title,
          description: text,
          labels: ["nightmill"],
        },
      },
    })) as { key?: unknown };
    if (typeof created.key !== "string") throw new ApprovalError("Jira opened no issue");
    return { ref: created.key, url: `${system.url}/browse/${created.key}`, label: created.key };
  },

  /** Whether the account reads the project, and it has the issue type: changes nothing. */
  async probe(system: Jira, secret: Secret, fetcher = fetch): Promise<string> {
    const auth = system.email === undefined ? bearer(secret) : basic(system.email, secret);
    const project = (await call(
      fetcher,
      system.url,
      `rest/api/2/project/${encodeURIComponent(system.project)}`,
      auth,
    )) as { name?: unknown; issueTypes?: { name?: unknown }[] };
    const types = (project.issueTypes ?? []).map(({ name }) => String(name));
    if (
      types.length > 0 &&
      !types.some((type) => type.toLowerCase() === system.issueType.toLowerCase())
    ) {
      throw new ApprovalError(
        `the project ${system.project} has no issue type ${system.issueType}: it has ${types.join(", ")}`,
      );
    }
    const name = typeof project.name === "string" ? ` (${project.name})` : "";
    return `Jira answered: the account reads the project ${system.project}${name}, which has the issue type ${system.issueType}`;
  },

  async look(system: Jira, secret: Secret, ref: string, fetcher = fetch): Promise<Looked> {
    const auth = system.email === undefined ? bearer(secret) : basic(system.email, secret);
    const issue = (await call(
      fetcher,
      system.url,
      `rest/api/2/issue/${encodeURIComponent(ref)}?fields=status,comment`,
      auth,
    )) as {
      fields?: {
        status?: { name?: string };
        comment?: { comments?: { body?: string; author?: { displayName?: string } }[] };
      };
    };
    const status = issue.fields?.status?.name?.toLowerCase() ?? "";
    if (lower(system.approved).has(status)) return { outcome: "approved" };
    if (!lower(system.rejected).has(status)) return {};
    const last = issue.fields?.comment?.comments?.at(-1);
    return {
      outcome: "rejected",
      ...(last?.body && { comment: last.body.slice(0, 4000) }),
      ...(last?.author?.displayName && { by: last.author.displayName }),
    };
  },
};

export const serviceNowApproval = {
  async open(system: ServiceNow, secret: Secret, request: ExternalRequest, fetcher = fetch) {
    const auth = system.user === undefined ? bearer(secret) : basic(system.user, secret);
    const { title, text } = describe(request);
    const created = (await call(
      fetcher,
      system.url,
      "api/now/table/change_request?sysparm_fields=sys_id,number",
      auth,
      { method: "POST", body: { ...system.fields, short_description: title, description: text } },
    )) as { result?: { sys_id?: unknown; number?: unknown } };
    const id = created.result?.sys_id;
    if (typeof id !== "string") throw new ApprovalError("ServiceNow opened no change request");
    const label = typeof created.result?.number === "string" ? created.result.number : id;
    return {
      ref: id,
      url: `${system.url}/nav_to.do?uri=change_request.do?sys_id=${encodeURIComponent(id)}`,
      label,
    };
  },

  /** Whether the account reads change requests: changes nothing. */
  async probe(system: ServiceNow, secret: Secret, fetcher = fetch): Promise<string> {
    const auth = system.user === undefined ? bearer(secret) : basic(system.user, secret);
    await call(
      fetcher,
      system.url,
      "api/now/table/change_request?sysparm_limit=1&sysparm_fields=sys_id",
      auth,
    );
    return "ServiceNow answered: the account reads change requests";
  },

  async look(system: ServiceNow, secret: Secret, ref: string, fetcher = fetch): Promise<Looked> {
    const auth = system.user === undefined ? bearer(secret) : basic(system.user, secret);
    const id = encodeURIComponent(ref);
    const change = (await call(
      fetcher,
      system.url,
      `api/now/table/change_request/${id}?sysparm_fields=approval,state`,
      auth,
    )) as { result?: { approval?: string; state?: string } };
    const approval = change.result?.approval;
    if (approval === "approved") return { outcome: "approved" };
    // 4 is Canceled, in ServiceNow's change model.
    if (change.result?.state === "4") {
      return { outcome: "rejected", comment: "The change request was cancelled in ServiceNow." };
    }
    if (approval !== "rejected") return {};
    // Who rejected, and why, if it can be read: the decision counts without it.
    const rejections = (await call(
      fetcher,
      system.url,
      `api/now/table/sysapproval_approver?sysparm_query=sysapproval=${id}^state=rejected&sysparm_fields=comments,approver&sysparm_display_value=true&sysparm_limit=1`,
      auth,
    ).catch(() => ({}))) as { result?: { comments?: string; approver?: string }[] };
    const rejection = rejections.result?.[0];
    return {
      outcome: "rejected",
      ...(rejection?.comments && { comment: rejection.comments.slice(0, 4000) }),
      ...(rejection?.approver && { by: rejection.approver }),
    };
  },
};
