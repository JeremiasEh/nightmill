import type {
  AgentsView,
  AgentView,
  ApiTokenView,
  AuditEventView,
  BackupsView,
  Changes,
  ComplianceView,
  CopiesView,
  CostRulesView,
  CostView,
  DeliveryView,
  Eval,
  FlowCheckView,
  GitHubAppForm,
  LoginView,
  ModelPriceView,
  NewApiTokenView,
  NewPasswordView,
  NotificationChannelView,
  OnboardingView,
  PackPreviewView,
  PackView,
  PersonalTokenView,
  PoliciesPreviewView,
  PoliciesView,
  PolicyExceptionView,
  PricesView,
  ProjectSettingsView,
  ProjectsSettingsView,
  ProjectView,
  PushView,
  Quality,
  RecordingsSetupView,
  RegistriesView,
  RepositoryChoiceView,
  Role,
  RolesView,
  RunLogView,
  SessionView,
  SettingsVersionView,
  SettingsView,
  SharedBudgetView,
  SnoozeView,
  StopView,
  TaskView,
  TicketDetailView,
  TicketView,
  UpdatesView,
  UserView,
} from "@nightmill/server/api";

export type { PoliciesPreviewView, PoliciesView };

import { queryOptions } from "@tanstack/react-query";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const { body, signal } = options;
  const response = await fetch(`/api/v1${path}`, {
    method,
    signal: signal ?? null,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
  if (response.status === 204) return undefined as T;
  // A proxy in between may answer with something other than JSON.
  const answer = await response.json().catch(() => undefined);
  if (response.ok && answer !== undefined) return answer as T;
  throw new ApiError(response.status, answer?.error ?? `the server answered ${response.status}`);
}

interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
}

/** The secrets, encrypted with the passphrase: a file to save. */
export async function downloadSecrets(input: { password: string; passphrase: string }) {
  const response = await fetch("/api/v1/setup/backups/secrets", {
    method: "POST",
    body: JSON.stringify(input),
    headers: { "content-type": "application/json" },
  });
  if (!response.ok) {
    const answer = await response.json().catch(() => undefined);
    throw new ApiError(response.status, answer?.error ?? `the server answered ${response.status}`);
  }
  const name =
    /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ??
    "nightmill-secrets.json";
  return { blob: await response.blob(), name };
}

export const login = (email: string, password: string) =>
  request<SessionView>("POST", "/session", { body: { email, password } });
export const logout = () => request<void>("DELETE", "/session");
export const setUpFirstAdmin = (input: {
  code: string;
  name: string;
  email: string;
  password: string;
}) => request<SessionView>("POST", "/setup", { body: input });
/** A page of the audit log, newest first; `before` continues after the last one seen. */
export const auditPage = (before?: number) =>
  request<{ events: AuditEventView[]; more: boolean }>(
    "GET",
    before === undefined ? "/audit" : `/audit?before=${before}`,
  );
export const backupsQuery = queryOptions({
  queryKey: ["backups"],
  queryFn: ({ signal }) => request<BackupsView>("GET", "/setup/backups", { signal }),
});
export const recordingsSetupQuery = queryOptions({
  queryKey: ["recordings-setup"],
  queryFn: ({ signal }) => request<RecordingsSetupView>("GET", "/setup/recordings", { signal }),
});
export const setUpRecordings = (input: {
  keepDays: number;
  s3?: Record<string, unknown>;
  azure?: Record<string, unknown>;
  webdav?: Record<string, unknown>;
  accessKeyId?: string;
  secretAccessKey?: string;
  sasToken?: string;
  password?: string;
}) => request<{ version: number }>("PUT", "/setup/recordings", { body: input });
/** An app asking to act for the person through OAuth, such as an assistant using nightmill's MCP server. */
export const oauthRequestQuery = (id: string) =>
  queryOptions({
    queryKey: ["oauth-request", id],
    queryFn: ({ signal }) =>
      request<{ client: string; redirectUri: string; expiresAt: string }>(
        "GET",
        `/oauth/requests/${encodeURIComponent(id)}`,
        { signal },
      ),
    retry: false,
  });
export const decideOAuthRequest = (id: string, approve: boolean) =>
  request<{ redirect: string }>("POST", `/oauth/requests/${encodeURIComponent(id)}`, {
    body: { approve },
  });
export const cliLoginQuery = (code: string) =>
  queryOptions({
    queryKey: ["cli-login", code],
    queryFn: ({ signal }) =>
      request<{ name: string; address: string; expiresAt: string }>(
        "GET",
        `/cli/logins/${encodeURIComponent(code)}`,
        {
          signal,
        },
      ),
    retry: false,
  });
export const decideCliLogin = (code: string, approve: boolean) =>
  request<void>("POST", `/cli/logins/${encodeURIComponent(code)}`, { body: { approve } });
export const personalTokensQuery = queryOptions({
  queryKey: ["personal-tokens"],
  queryFn: ({ signal }) =>
    request<{ tokens: PersonalTokenView[] }>("GET", "/session/tokens", { signal }),
});
export const revokePersonalToken = (id: string) =>
  request<void>("DELETE", `/session/tokens/${encodeURIComponent(id)}`);
export const pushQuery = queryOptions({
  queryKey: ["push"],
  queryFn: ({ signal }) => request<PushView>("GET", "/push", { signal }),
});
export const addPushSubscription = (subscription: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label: string;
}) => request<{ id: string }>("POST", "/push/subscriptions", { body: subscription });
export const removePushSubscription = (id: string) =>
  request<void>("DELETE", `/push/subscriptions/${encodeURIComponent(id)}`);
export const testPush = () => request<{ sent: number; failed: number }>("POST", "/push/test");
export const snoozesQuery = queryOptions({
  queryKey: ["snoozes"],
  queryFn: ({ signal }) => request<{ snoozes: SnoozeView[] }>("GET", "/snoozes", { signal }),
});
export const snooze = (ticketId: string, until: Date) =>
  request<void>("PUT", `/tickets/${encodeURIComponent(ticketId)}/snooze`, {
    body: { until: until.toISOString() },
  });
export const wake = (ticketId: string) =>
  request<void>("DELETE", `/tickets/${encodeURIComponent(ticketId)}/snooze`);
export const onboardingQuery = queryOptions({
  queryKey: ["onboarding"],
  queryFn: ({ signal }) => request<OnboardingView>("GET", "/onboarding", { signal }),
});
export const saveOnboarding = (input: { answers: OnboardingView["answers"]; finished?: boolean }) =>
  request<OnboardingView>("PUT", "/onboarding", { body: input });
export const updatesQuery = queryOptions({
  queryKey: ["updates"],
  queryFn: ({ signal }) => request<UpdatesView>("GET", "/setup/updates", { signal }),
  staleTime: 60 * 60_000,
});
export type { ModelPriceView, PricesView };
export const pricesQuery = queryOptions({
  queryKey: ["prices"],
  queryFn: ({ signal }) => request<PricesView>("GET", "/prices", { signal }),
});
/** Sets what `model` (or all that begin so, or `*\/*`) costs; `null` takes the price away. */
export const setPrice = (model: string, price: ModelPriceView | null) =>
  request<{ version: number }>("PUT", "/prices", { body: { model, price } });
export const policiesQuery = queryOptions({
  queryKey: ["policies"],
  queryFn: ({ signal }) => request<PoliciesView>("GET", "/policies", { signal }),
});
export type PoliciesKind = "principles" | "skills";
/** Where a part of the policies are: what all projects get, or a project group's. */
const policiesPath = (group: string | undefined) =>
  group === undefined ? "/policies" : `/policies/groups/${encodeURIComponent(group)}`;
export const setPoliciesEntry = (
  kind: PoliciesKind,
  name: string,
  input: { text: string; required: boolean; description?: string },
  group?: string,
) =>
  request<{ version: number }>(
    "PUT",
    `${policiesPath(group)}/${kind}/${encodeURIComponent(name)}`,
    {
      body: input,
    },
  );
/** `networks: null`: projects may use any network profile. */
export type MinimumChange = Omit<PoliciesView["minimum"], "networks"> & {
  networks: string[] | null;
};
export const setPoliciesMinimum = (minimum: MinimumChange, group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/minimum`, { body: minimum });
/** What the change would do to the projects, without storing it: those it changes. */
export const previewPoliciesMinimum = (minimum: MinimumChange, group?: string) =>
  request<{ preview: PoliciesPreviewView[] }>(
    "PUT",
    `${policiesPath(group)}/minimum?preview=true`,
    {
      body: minimum,
    },
  );
export type RunRules = PoliciesView["runs"];
/** What all projects, or a group's, may spend; without either limit there is no budget. */
export const setPoliciesBudget = (
  budget: { dayUsd: number | null; monthUsd: number | null; alerts: number[] },
  group?: string,
) => request<{ version: number }>("PUT", `${policiesPath(group)}/budget`, { body: budget });
/** The cost limit per ticket and the factor of unusual costs; `null`: none, left out: as above. */
export const setPoliciesCosts = (costs: CostRulesView, group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/costs`, { body: costs });
/** A project's own cost rules; none of its own makes it follow its groups and the policies. */
export const setProjectCosts = (slug: string, costs: CostRulesView) =>
  request<{ version: number }>("PUT", `/projects/${encodeURIComponent(slug)}/costs`, {
    body: costs,
  });
/** How many runs at once, and their priority; `null` leaves it to the level above. */
export const setPoliciesRuns = (
  runs: { max: number | null; priority: RunRules["priority"] | null },
  group?: string,
) => request<{ version: number }>("PUT", `${policiesPath(group)}/runs`, { body: runs });
/** A project's own limit of runs at once and priority; both `null` follow its groups and the policies. */
export const setProjectRuns = (
  slug: string,
  runs: { max: number | null; priority: RunRules["priority"] | null },
) =>
  request<{ version: number }>("PUT", `/projects/${encodeURIComponent(slug)}/runs`, {
    body: runs,
  });
/** When nightmill tightens autonomy: a rate from 0 to 1, `null` never; left out as the level above. */
export const setPoliciesAutonomy = (
  rules: {
    failureRate?: number | null | undefined;
    reworkRate?: number | null | undefined;
    window: number | null;
  },
  group?: string,
) => request<{ version: number }>("PUT", `${policiesPath(group)}/autonomy`, { body: rules });
export const setPoliciesModels = (models: ModelRules, group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/models`, { body: models });
/** A project's own models; empty ones make it follow the policies again. */
export const setProjectModels = (slug: string, models: ModelRules) =>
  request<{ version: number }>("PUT", `/projects/${encodeURIComponent(slug)}/models`, {
    body: models,
  });
export type ModelRules = PoliciesView["models"];
export const setPoliciesRegistries = (registries: string[], group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/registries`, {
    body: { registries },
  });
export const setPoliciesMcp = (servers: string[], group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/mcp`, { body: { servers } });
/** A stage of the organization's library, as `factory.yaml` writes one. */
export const setLibraryStage = (name: string, stage: Record<string, unknown>, group?: string) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/stages/${encodeURIComponent(name)}`, {
    body: stage,
  });
/** The draft of a flow's next version: its `stages` and `edges` as `factory.yaml` writes them. */
/** How a flow would run for projects of the scope, and what is wrong with it. */
export const checkFlow = (
  flow: { stages: Record<string, unknown>; edges?: unknown[] | null },
  group?: string,
) =>
  request<FlowCheckView>("POST", `${policiesPath(group)}/flows/check`, {
    body: { stages: flow.stages, ...(Array.isArray(flow.edges) && { edges: flow.edges }) },
  });
export type { FlowCheckView };
export const setFlowDraft = (
  name: string,
  draft: {
    title?: string | null;
    description?: string | null;
    stages: Record<string, unknown>;
    edges?: unknown[];
  },
  group?: string,
) =>
  request<{ version: number }>("PUT", `${policiesPath(group)}/flows/${encodeURIComponent(name)}`, {
    body: draft,
  });
export const publishFlow = (name: string, group?: string) =>
  request<{ version: number }>(
    "POST",
    `${policiesPath(group)}/flows/${encodeURIComponent(name)}/publish`,
  );
export const dropFlowDraft = (name: string, group?: string) =>
  request<{ version: number }>(
    "DELETE",
    `${policiesPath(group)}/flows/${encodeURIComponent(name)}/draft`,
  );
export const removeFlow = (name: string, group?: string) =>
  request<{ version: number }>(
    "DELETE",
    `${policiesPath(group)}/flows/${encodeURIComponent(name)}`,
  );
export const setFlowPolicy = (
  policy:
    | { mode: "open" }
    | { mode: "choose"; offer: string[] }
    | { mode: "enforced"; flow: string; rules: { labels: string[]; flow: string }[] },
  group?: string,
) => request<{ version: number }>("PUT", `${policiesPath(group)}/flow-policy`, { body: policy });
export const removeFlowPolicy = (group?: string) =>
  request<{ version: number }>("DELETE", `${policiesPath(group)}/flow-policy`);
/** A stage pack: a git repository of stages and flows, at a tag or commit. */
export const setStagePack = (
  name: string,
  pack: { repository: string; ref: string; scm?: string },
) =>
  request<{ version: number }>("PUT", `/policies/packs/${encodeURIComponent(name)}`, {
    body: pack,
  });
/** Where group maintainers' checks may take their images from. */
export const setCheckRegistries = (registries: string[]) =>
  request<{ version: number }>("PUT", "/policies/check-registries", { body: { registries } });
/** Tries an `external` stage's system as written, changing nothing there. */
export const testLibraryStage = (name: string, stage: Record<string, unknown>) =>
  request<{ ok: boolean; said: string }>("POST", "/policies/stages/test", {
    body: { name, stage },
  });
export const removeStagePack = (name: string) =>
  request<{ version: number }>("DELETE", `/policies/packs/${encodeURIComponent(name)}`);
export const stagePackTags = (name: string) =>
  request<{ tags: { name: string; commit: string }[] }>(
    "GET",
    `/policies/packs/${encodeURIComponent(name)}/tags`,
  );
export const previewStagePack = (name: string, ref: string) =>
  request<PackPreviewView>("POST", `/policies/packs/${encodeURIComponent(name)}/preview`, {
    body: { ref },
  });
export type { PackPreviewView, PackView };
export const removeLibraryStage = (name: string, group?: string) =>
  request<{ version: number }>(
    "DELETE",
    `${policiesPath(group)}/stages/${encodeURIComponent(name)}`,
  );
export const removePoliciesEntry = (kind: PoliciesKind, name: string, group?: string) =>
  request<{ version: number }>(
    "DELETE",
    `${policiesPath(group)}/${kind}/${encodeURIComponent(name)}`,
  );
export const setPoliciesGroup = (
  name: string,
  input: { description?: string; projects: string[]; maintainers?: string[] },
) => request<{ version: number }>("PUT", policiesPath(name), { body: input });
export const removePoliciesGroup = (name: string) =>
  request<{ version: number }>("DELETE", policiesPath(name));

export const usersQuery = queryOptions({
  queryKey: ["users"],
  queryFn: ({ signal }) => request<{ users: UserView[] }>("GET", "/users", { signal }),
});
const userPath = (email: string) => `/users/${encodeURIComponent(email)}`;
export const addUser = (input: { email: string; name?: string; role: string }) =>
  request<NewPasswordView>("POST", "/users", { body: input });
/** A role's name: a company's, such as `product-owner`, or `viewer`, `reviewer`, `admin`. */
export const setUserRole = (email: string, role: string) =>
  request<void>("PUT", `${userPath(email)}/role`, { body: { role } });
export const resetUserPassword = (email: string) =>
  request<NewPasswordView>("POST", `${userPath(email)}/password`);
export const removeUser = (email: string) => request<void>("DELETE", userPath(email));
export const agentsQuery = queryOptions({
  queryKey: ["agents"],
  queryFn: ({ signal }) => request<AgentsView>("GET", "/agents", { signal }),
});
export type { AgentView };
/** What the web interface sets of an agent; see `AgentChange` on the server. */
export interface AgentChange {
  plugin: "claude-code" | "opencode" | "codex" | "gemini-cli" | "custom";
  /** A custom agent: its image, by digest. */
  image?: string;
  /** A custom agent: what starts it; empty for the image's `nightmill-agent`. */
  command?: string[];
  /** A custom agent: the providers whose API it speaks. */
  providers?: string[];
  credential?: "api-key" | "oauth";
  maxBudgetUsd?: number | null;
  otherModels?: boolean;
  /** The model of its stages that name none: an alias or `<provider>/<model>`; null: the default. */
  model?: string | null;
  /** How many of its runs go on at once, in all projects; null: no limit of its own. */
  maxRuns?: number | null;
  /** What it is for and how it works, before each stage's prompt; null: none. */
  instructions?: string | null;
  /** MCP servers of the company's policies it always has; left out: as they are. */
  mcp?: string[];
  /** Skills of the company's policies it always has; left out: as they are. */
  skills?: string[];
}
export const changeAgent = (name: string, change: AgentChange) =>
  request<{ version: number; restart: true }>("PUT", `/agents/${encodeURIComponent(name)}`, {
    body: change,
  });
export const removeAgent = (name: string) =>
  request<{ version: number; restart: true }>("DELETE", `/agents/${encodeURIComponent(name)}`);
export const registriesQuery = queryOptions({
  queryKey: ["registries"],
  queryFn: ({ signal }) => request<RegistriesView>("GET", "/registries", { signal }),
});
export type { RegistriesView };
/** Sets a registry's login; `password` sealed for the runner, see `registryLoginSeal`. */
export const setImageRegistry = (
  registry: string,
  login: { username: string; password: unknown },
) =>
  request<{ version: number; restart: true }>(
    "PUT",
    `/registries/images/${encodeURIComponent(registry)}`,
    { body: login },
  );
export const removeImageRegistry = (registry: string) =>
  request<{ version: number; restart: true }>(
    "DELETE",
    `/registries/images/${encodeURIComponent(registry)}`,
  );
/** A package registry for the egress proxy; `sealed` is its credential, see `packageRegistrySeal`. */
export const setPackageRegistry = (
  name: string,
  registry: {
    url: string;
    credential: "none" | "bearer" | "basic" | { header: string };
    sealed?: unknown;
  },
) => request<void>("PUT", `/registries/packages/${encodeURIComponent(name)}`, { body: registry });
export const removePackageRegistry = (name: string) =>
  request<void>("DELETE", `/registries/packages/${encodeURIComponent(name)}`);
export const projectSettingsQuery = queryOptions({
  queryKey: ["setup", "projects"],
  queryFn: ({ signal }) => request<ProjectsSettingsView>("GET", "/setup/projects", { signal }),
});
export type { ProjectSettingsView };
/** What the web interface changes of a project; see `ProjectChange` on the server. */
export interface ProjectChange {
  name?: string | null;
  /** Where its pipeline is in the repository; `null`: `factory.yaml`. */
  factory?: string | null;
  tracker?: "git" | "issues" | "jira" | "linear";
  /** The settings of `jira` or `linear`; left out, a project on that tracker keeps its own. */
  trackerWith?: Record<string, unknown>;
  budget?: { dayUsd?: number; monthUsd?: number } | null;
  roles?: Record<string, string[]>;
  /** All its other repositories, by a short name; empty takes them away. */
  repositories?: Record<string, { repository: string; scm?: string }>;
}
export const changeProject = (slug: string, change: ProjectChange) =>
  request<{ restart: true }>("PUT", `/setup/projects/${encodeURIComponent(slug)}`, {
    body: change,
  });
/** How ready a project's repository is for nightmill: see `Readiness` on the server. */
export interface ReadinessView {
  score: number;
  level: "ready" | "partly" | "not-ready";
  findings: {
    key: string;
    title: string;
    ok: boolean;
    weight: number;
    detail: string;
    advice: string | null;
  }[];
  commit: string;
  checkedAt: string;
}
export const checkReadiness = (slug: string) =>
  request<{ readiness: ReadinessView }>("GET", `/projects/${encodeURIComponent(slug)}/readiness`);
export const readinessTickets = (slug: string) =>
  request<{
    tickets: { finding: string; ticket: string | null; started: boolean; reason?: string }[];
  }>("POST", `/projects/${encodeURIComponent(slug)}/readiness/tickets`, { body: {} });
/** Gives a project the autonomy back that nightmill took for its failures or rework. */
export const restoreAutonomy = (slug: string) =>
  request<{ autonomy: ProjectView["autonomy"] }>(
    "POST",
    `/projects/${encodeURIComponent(slug)}/autonomy/restore`,
  );
export const removeProject = (slug: string) =>
  request<{ restart: true }>("DELETE", `/setup/projects/${encodeURIComponent(slug)}`);
/** A change of a project's factory.yaml, proposed as a pull request; see `FactoryChange` on the server. */
export interface FactoryChange {
  stages?: Record<
    string,
    {
      gate?: "auto" | "review" | "manual";
      model?: string | null;
      environments?: Record<string, "auto" | "review" | "manual">;
    }
  >;
  risk?: { autoApprove?: "none" | "low" | "medium"; autoMerge?: boolean };
  pullRequest?: { failedChecks?: boolean; comments?: boolean };
  /** Its own flow as a whole: its stages and edges, in place of those it has. */
  flow?: { stages: Record<string, Record<string, unknown>>; edges?: unknown[] };
}
/** A project's own flow as its factory.yaml writes it, and the flow it takes instead, if any. */
export const ownFlow = (slug: string) =>
  request<{
    stages: Record<string, Record<string, unknown>>;
    edges: unknown[] | null;
    takes: string | null;
  }>("GET", `/setup/projects/${encodeURIComponent(slug)}/flow`);
/** A project's own flow as the project would take it. */
export const checkProjectFlow = (
  slug: string,
  flow: { stages: Record<string, unknown>; edges?: unknown[] | null },
) =>
  request<FlowCheckView>("POST", `/setup/projects/${encodeURIComponent(slug)}/flow/check`, {
    body: { stages: flow.stages, ...(Array.isArray(flow.edges) && { edges: flow.edges }) },
  });
/** How a project works, as nightmill read its `factory.yaml` last. */
export type PipelineView = NonNullable<ProjectSettingsView["pipeline"]>;
export const proposeFactory = (slug: string, change: FactoryChange) =>
  request<{ pullRequest: string; changes: string[] }>(
    "POST",
    `/setup/projects/${encodeURIComponent(slug)}/factory`,
    { body: change },
  );
export const rolesQuery = queryOptions({
  queryKey: ["roles"],
  queryFn: ({ signal }) => request<RolesView>("GET", "/roles", { signal }),
});
export type RoleView = RolesView["roles"][number];
export type GateKind = RoleView["gates"][number];
/** What a role defines, as the settings hold it. */
export type RoleDefinition = Pick<RoleView, "title" | "access" | "gates" | "answers"> & {
  description?: string;
};
export const setRoles = (roles: Record<string, RoleDefinition>) =>
  request<{ version: number }>("PUT", "/roles", { body: { roles } });
export const tokensQuery = queryOptions({
  queryKey: ["tokens"],
  queryFn: ({ signal }) => request<{ tokens: ApiTokenView[] }>("GET", "/tokens", { signal }),
});
export const createToken = (input: { name: string; role: Role | "audit"; days: number }) =>
  request<NewApiTokenView>("POST", "/tokens", { body: input });
export const revokeToken = (name: string) =>
  request<void>("DELETE", `/tokens/${encodeURIComponent(name)}`);
export const changePassword = (current: string, password: string) =>
  request<void>("POST", "/password", { body: { current, password } });
export const getRunLog = (runId: string, after: number, signal: AbortSignal) =>
  request<RunLogView>("GET", `/runs/${encodeURIComponent(runId)}/log?after=${after}`, { signal });

/** What a person says about a file, or a line of it as it is after the change. */
export interface LineComment {
  path: string;
  line?: number;
  body: string;
}
export interface DecisionInput {
  stage: string;
  attempt: number;
  decision: "approved" | "rejected";
  comment: string;
  comments?: LineComment[];
}
export interface AnswersInput {
  stage: string;
  attempt: number;
  /** One per question, in their order; empty leaves it to the agent. */
  answers: string[];
}
/** What a human can do to a ticket. Answers with the ticket as it is afterwards. */
export type TicketAction =
  | ({ type: "decision" } & DecisionInput)
  | ({ type: "answers" } & AnswersInput)
  | { type: "retry" }
  | { type: "cancel" }
  /** Ends a take-over: the agent goes on from the developer's work. */
  | { type: "give-back"; message: string }
  /** The merged change failed afterwards. */
  | { type: "failure"; reason: string }
  /** The recorded failure was none. */
  | { type: "dismiss-failure" };
export const actOn = (id: string, { type, ...body }: TicketAction) =>
  type === "dismiss-failure"
    ? request<TicketDetailView>("DELETE", `/tickets/${encodeURIComponent(id)}/failure`)
    : request<TicketDetailView>("POST", `/tickets/${encodeURIComponent(id)}/${type}`, { body });

export const settingsVersionsQuery = queryOptions({
  queryKey: ["settings", "versions"],
  queryFn: ({ signal }) =>
    request<{ versions: SettingsVersionView[] }>("GET", "/settings/versions", { signal }),
});
/** A new version of the stored settings, made from version `base`. */
export const storeSettings = (change: {
  base: number;
  settings: Record<string, unknown>;
  comment: string;
}) => request<{ version: number }>("PUT", "/settings", { body: change });
/** A JSON Schema, as far as the API reference shows it. */
export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  description?: string;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}
export interface ApiOperation {
  operationId: string;
  tags: string[];
  summary: string;
  description: string;
  /** null: needs no login. */
  "x-nightmill-role": string | null;
  "x-nightmill-token": boolean;
  parameters?: {
    name: string;
    in: "path" | "query";
    required: boolean;
    schema: JsonSchema;
    description?: string;
  }[];
  requestBody?: {
    description?: string;
    content: Record<string, { schema: JsonSchema }>;
  };
}
export interface OpenApiView {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, ApiOperation>>;
}
export const openApiQuery = queryOptions({
  queryKey: ["openapi"],
  queryFn: ({ signal }) => request<OpenApiView>("GET", "/openapi.json", { signal }),
  staleTime: Number.POSITIVE_INFINITY,
});
export const settingsQuery = queryOptions({
  queryKey: ["settings"],
  queryFn: ({ signal }) => request<SettingsView>("GET", "/settings", { signal }),
});
export const repositoriesQuery = queryOptions({
  queryKey: ["setup", "repositories"],
  queryFn: ({ signal }) =>
    request<{ repositories: RepositoryChoiceView[] }>("GET", "/setup/repositories", { signal }),
});
export interface NewProjectInput {
  repository: string;
  scm: string;
  slug: string;
  /** `issues`: those of the repository on GitHub or GitLab. */
  tracker: "issues" | "git" | "jira" | "linear";
  trackerWith?: Record<string, unknown>;
  preset: "direct" | "story" | "architecture";
  autonomy: "none" | "low" | "medium";
  monthUsd?: number;
}
export const addProject = (input: NewProjectInput) =>
  request<{ slug: string; pullRequest: string | null }>("POST", "/projects", { body: input });
export const startGitHubApp = (input: {
  organization: string;
  host: string;
  returnTo?: "/setup" | "/welcome";
}) => request<GitHubAppForm>("POST", "/setup/github", { body: input });

/** The egress proxy's model credentials, by provider. */
export interface ModelAccessView {
  /** What the browser seals for; absent without a sealing key. */
  sealingKey?: string;
  credentials: Record<
    string,
    {
      name: string;
      source: "file" | "sealed" | "missing";
      /** What to seal it under, if not its name: name and address, for a provider set up here. */
      seal?: string;
    }
  >;
  /** Providers set up here, by name; absent where the proxy takes them from its config file only. */
  managed?: Record<string, ModelProviderInput>;
  /** Whether the operator allows a Claude subscription. */
  allowSubscription?: boolean;
  /** Whether the operator allows a model of your own. */
  allowCustom?: boolean;
}

/** A model provider, as the egress proxy takes it; addresses of known kinds come from the proxy. */
export type ModelProviderInput =
  | { kind: "anthropic"; credential?: "api-key" | "oauth" }
  | { kind: "openai" }
  | { kind: "bedrock"; region: string }
  | { kind: "vertex"; project: string; region: string }
  | { kind: "custom"; upstream: string; credential?: "api-key" | "none" };
export const modelAccessQuery = queryOptions({
  queryKey: ["setup", "model"],
  queryFn: ({ signal }) => request<ModelAccessView>("GET", "/setup/model", { signal }),
});
/** The models a provider lists, through the egress proxy; 404 if it lists none. */
export const providerModelsQuery = (name: string) =>
  queryOptions({
    queryKey: ["setup", "model", "providers", name, "models"],
    queryFn: ({ signal }) =>
      request<{ models: string[] }>(
        "GET",
        `/setup/model/providers/${encodeURIComponent(name)}/models`,
        { signal },
      ),
    staleTime: 10 * 60_000,
    retry: false,
  });
/** `sealed` is what only the egress proxy can open (`@nightmill/sdk/sealed`). */
export const setModelCredential = (name: string, sealed: unknown) =>
  request<void>("PUT", `/setup/model/${encodeURIComponent(name)}`, { body: { sealed } });

export const setModelProvider = (name: string, provider: ModelProviderInput) =>
  request<void>("PUT", `/setup/model/providers/${encodeURIComponent(name)}`, { body: provider });
export const removeModelProvider = (name: string) =>
  request<void>("DELETE", `/setup/model/providers/${encodeURIComponent(name)}`);

/** Sign-in through OpenID Connect: `oidc` as under `login.oidc` in nightmill.yaml. */
/** The stored secrets, and those the configuration uses: never their values. */
export interface SecretsView {
  available: boolean;
  /** Vault gives plugin secrets, too. */
  vault: boolean;
  secrets: { name: string; updatedAt: string; updatedBy: string | null; file: boolean }[];
  needed: { name: string; for: string; optional: boolean; stored: boolean; file: boolean }[];
}
export const secretsQuery = queryOptions({
  queryKey: ["secrets", "all"],
  queryFn: ({ signal }) => request<SecretsView>("GET", "/secrets", { signal }),
});
export const removeSecret = (name: string) =>
  request<void>("DELETE", `/secrets/${encodeURIComponent(name)}`);
/** Whether a secret is there, stored in nightmill or as a file: never its value. */
export const secretQuery = (name: string) =>
  queryOptions({
    queryKey: ["secrets", name],
    queryFn: ({ signal }) =>
      request<{
        name: string;
        available: boolean;
        stored: boolean;
        file: boolean;
        updatedAt: string | null;
      }>("GET", `/secrets/${encodeURIComponent(name)}`, { signal }),
  });
/** Stores a secret of nightmill's, such as `gitlab_token`; it cannot be read back. */
export const setSecret = (name: string, value: string) =>
  request<void>("PUT", `/secrets/${encodeURIComponent(name)}`, { body: { value } });
export const setUpLogin = (input: { oidc: Record<string, unknown>; clientSecret?: string }) =>
  request<{ version: number }>("PUT", "/setup/login", { body: input });

/** Copies of the backups elsewhere: one of `s3`, `azure` and `webdav`, as under `backups.copies` in nightmill.yaml. */
export const setUpCopies = (input: {
  s3?: Record<string, unknown>;
  azure?: Record<string, unknown>;
  webdav?: Record<string, unknown>;
  keep: number;
  accessKeyId?: string;
  secretAccessKey?: string;
  sasToken?: string;
  password?: string;
}) => request<{ version: number }>("PUT", "/setup/backups/copies", { body: input });
export const stopCopies = () => request<{ version: number }>("DELETE", "/setup/backups/copies");
export const copyNow = () => request<CopiesView>("POST", "/setup/backups/copies/run");

/** `null` without a login. */
export const sessionQuery = queryOptions({
  queryKey: ["session"],
  queryFn: async ({ signal }) => {
    try {
      return await request<SessionView>("GET", "/session", { signal });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
  staleTime: Number.POSITIVE_INFINITY,
});

/** Where the browser goes to sign in at the provider. */
export const OIDC_LOGIN = "/api/v1/login/oidc";
export const loginQuery = queryOptions({
  queryKey: ["login"],
  queryFn: ({ signal }) => request<LoginView>("GET", "/login", { signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: ({ signal }) => request<{ projects: ProjectView[] }>("GET", "/projects", { signal }),
  refetchInterval: 15_000,
});

export const startTask = ({ project, name }: Pick<TaskView, "project" | "name">) =>
  request<TicketDetailView>(
    "POST",
    `/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(name)}/start`,
  );
export const tasksQuery = queryOptions({
  queryKey: ["tasks"],
  queryFn: ({ signal }) => request<{ tasks: TaskView[] }>("GET", "/tasks", { signal }),
  refetchInterval: 10_000,
});

export const COST_PERIODS = ["day", "month", "all"] as const;
export type CostPeriod = (typeof COST_PERIODS)[number];
/** The address of the CSV of costs for the period: all time means the last 400 days. */
export function costsExportUrl(period: CostPeriod, now = new Date()): string {
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const today = day(now);
  const from =
    period === "day"
      ? today
      : period === "month"
        ? `${today.slice(0, 8)}01`
        : day(new Date(now.getTime() - 399 * 86_400_000));
  return `/api/v1/costs/export?from=${from}&to=${today}`;
}

export const costsQuery = (period: CostPeriod) =>
  queryOptions({
    queryKey: ["costs", period],
    queryFn: ({ signal }) =>
      request<{ costs: CostView[]; budgets?: SharedBudgetView[] }>(
        "GET",
        `/costs?period=${period}`,
        { signal },
      ),
    refetchInterval: 15_000,
  });

export const DELIVERY_WEEKS = [4, 12, 26, 52] as const;
export type DeliveryWeeks = (typeof DELIVERY_WEEKS)[number];
export const deliveryQuery = (weeks: number) =>
  queryOptions({
    queryKey: ["delivery", weeks],
    queryFn: ({ signal }) => request<DeliveryView>("GET", `/delivery?weeks=${weeks}`, { signal }),
    refetchInterval: 60_000,
  });

export const qualityQuery = queryOptions({
  queryKey: ["quality"],
  queryFn: ({ signal }) =>
    request<{ quality: Quality[]; evals: Eval[] }>("GET", "/quality", { signal }),
  refetchInterval: 10_000,
});
export interface EvalStart {
  project: string;
  stage: string;
  model?: string | undefined;
  promptRef?: string | undefined;
  runs: { id: string } | { last: number };
  judge: boolean;
}
export const startEval = ({ project, ...body }: EvalStart) =>
  request<Eval>("POST", `/projects/${encodeURIComponent(project)}/evals`, { body });

export interface TicketFilter {
  project?: string | undefined;
  /** Comma-separated. */
  status: string;
  limit: number;
}
export const ticketsQuery = ({ project, status, limit }: TicketFilter) =>
  queryOptions({
    queryKey: ["tickets", { project, status, limit }],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ status, limit: String(limit) });
      if (project !== undefined) query.set("project", project);
      return request<{ tickets: TicketView[]; more: boolean }>("GET", `/tickets?${query}`, {
        signal,
      });
    },
    refetchInterval: 5000,
  });

/** Everything that waits for a human. */
export const inboxQuery = ticketsQuery({ status: "waiting", limit: 200 });

/** At a commit, so that what someone is reading does not change under their eyes. */
export const changesQuery = (id: string, sha: string | null, since: string | undefined) =>
  queryOptions({
    queryKey: ["changes", id, sha, since],
    queryFn: ({ signal }) => {
      const query = since === undefined ? "" : `?since=${since}`;
      return request<Changes>("GET", `/tickets/${encodeURIComponent(id)}/changes${query}`, {
        signal,
      });
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

export const ticketQuery = (id: string) =>
  queryOptions({
    queryKey: ["ticket", id],
    queryFn: ({ signal }) =>
      request<TicketDetailView>("GET", `/tickets/${encodeURIComponent(id)}`, { signal }),
    refetchInterval: 3000,
  });

/** Work an agent noticed on a ticket but left alone, as out of scope. */
export interface FollowUpView {
  id: string;
  title: string;
  body: string;
  status: "proposed" | "started" | "dismissed";
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  project: string;
  ticketId: string;
  ticket: string;
  ticketTitle: string;
  startedTicketId: string | null;
  startedTicket: string | null;
  /** Whether the account may start or dismiss it: the project's administrators. */
  mayStart: boolean;
}
export const ticketFollowUpsQuery = (ticketId: string) =>
  queryOptions({
    queryKey: ["follow-ups", ticketId],
    queryFn: ({ signal }) =>
      request<{ followUps: FollowUpView[] }>(
        "GET",
        `/tickets/${encodeURIComponent(ticketId)}/follow-ups`,
        { signal },
      ),
  });
export const followUpsQuery = queryOptions({
  queryKey: ["follow-ups"],
  queryFn: ({ signal }) => request<{ followUps: FollowUpView[] }>("GET", "/follow-ups", { signal }),
  refetchInterval: 30_000,
});
export const startFollowUp = (followUp: Pick<FollowUpView, "id" | "ticketId">) =>
  request<{ ticket: string; ticketId: string }>(
    "POST",
    `/tickets/${encodeURIComponent(followUp.ticketId)}/follow-ups/${encodeURIComponent(followUp.id)}/start`,
  );
export const dismissFollowUp = (followUp: Pick<FollowUpView, "id" | "ticketId">) =>
  request<void>(
    "POST",
    `/tickets/${encodeURIComponent(followUp.ticketId)}/follow-ups/${encodeURIComponent(followUp.id)}/dismiss`,
  );

export const stopsQuery = queryOptions({
  queryKey: ["stops"],
  queryFn: ({ signal }) => request<{ stops: StopView[] }>("GET", "/stops", { signal }),
  refetchInterval: 30_000,
});
/** Emergency stop: stops all runs where it says, and holds those to come. */
export const setStop = (stop: { scope: StopView["scope"]; name?: string; reason: string }) =>
  request<{ stopped: number }>("PUT", "/stops", { body: stop });
export const liftStop = ({ scope, name }: Pick<StopView, "scope" | "name">) =>
  request<{ resumed: true }>(
    "DELETE",
    `/stops?${new URLSearchParams({ scope, ...(scope === "instance" ? {} : { name }) })}`,
  );
export const notificationsQuery = queryOptions({
  queryKey: ["notifications"],
  queryFn: ({ signal }) =>
    request<{ channels: NotificationChannelView[] }>("GET", "/notifications", { signal }),
});
export const testNotification = (name: string) =>
  request<{ sent: true }>("POST", `/notifications/${encodeURIComponent(name)}/test`);

/** Where `audit.forward` sends the audit log, and how far each target got. */
export const auditForwardingQuery = queryOptions({
  queryKey: ["audit", "forwarding"],
  queryFn: ({ signal }) =>
    request<{
      targets: {
        name: string;
        kind: "https" | "otlp";
        seq: number;
        behind: number;
        sentAt: string | null;
        error: string | null;
      }[];
    }>("GET", "/audit/forwarding", { signal }),
  refetchInterval: 30_000,
});

/** Follows the audit log's hash chain. */
export const verifyAuditLog = () =>
  request<{
    ok: boolean;
    entries: number;
    head: { seq: number; hash: string; at: string } | null;
    broken?: { seq: number; reason: string };
  }>("GET", "/audit/verify");

/** Lets a project off one of the policies' rules until a day. */
export const setException = (exception: Omit<PolicyExceptionView, "active">) =>
  request<{ version: number }>("PUT", "/policies/exceptions", { body: exception });
export const endException = ({ project, rule }: Pick<PolicyExceptionView, "project" | "rule">) =>
  request<{ version: number }>(
    "DELETE",
    `/policies/exceptions?${new URLSearchParams({ project, rule })}`,
  );
export const complianceQuery = queryOptions({
  queryKey: ["compliance"],
  queryFn: ({ signal }) =>
    request<{ projects: ComplianceView[] }>("GET", "/compliance", { signal }),
});
