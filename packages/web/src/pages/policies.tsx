import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { createContext, type FormEvent, useContext, useState } from "react";
import { AutonomySection } from "../components/autonomy-rules.js";
import { CostRulesSection } from "../components/costs-rules.js";
import { ComplianceSection, ExceptionsSection } from "../components/exceptions.js";
import { FlowLibrarySection } from "../components/flow-library.js";
import { FlowPolicySection } from "../components/flow-policy.js";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { StageLibrarySection } from "../components/stage-library.js";
import { StagePacksSection } from "../components/stage-packs.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import {
  type MinimumChange,
  type PoliciesKind,
  type PoliciesPreviewView,
  type PoliciesView,
  policiesQuery,
  previewPoliciesMinimum,
  type RunRules,
  removePoliciesEntry,
  removePoliciesGroup,
  sessionQuery,
  setCheckRegistries,
  setPoliciesBudget,
  setPoliciesEntry,
  setPoliciesGroup,
  setPoliciesMcp,
  setPoliciesMinimum,
  setPoliciesRegistries,
  setPoliciesRuns,
  setProjectRuns,
} from "../lib/api.js";
import { cn } from "../lib/utils.js";
import { ModelsSection } from "./models.js";

interface Entry {
  name: string;
  text: string;
  required: boolean;
  description?: string;
}

/** How each part of the policies are named and explained. */
const KINDS: Record<
  PoliciesKind,
  {
    title: string;
    one: string;
    intro: React.ReactNode;
    empty: string;
    textLabel: string;
    placeholder: string;
    requiredLabel: (group: string | undefined) => string;
  }
> = {
  principles: {
    title: "Principles",
    one: "principle",
    intro: (
      <>
        Guidelines every agent reads before it works, besides those in each repository: how you
        write code, what is never allowed. A project takes an optional one with{" "}
        <code>principles: [org://&lt;name&gt;]</code> in its <code>factory.yaml</code>.
      </>
    ),
    empty:
      "No principles yet. Start with what every change must respect, such as how secrets are handled.",
    textLabel: "The principle, in Markdown",
    placeholder: "# Secrets\n\nNever log or commit secrets. Read them from files…",
    requiredLabel: (group) =>
      `Required: the agents of every project${group ? ` in ${group}` : ""} follow it, whatever they name.`,
  },
  skills: {
    title: "Skills",
    one: "skill",
    intro: (
      <>
        Instructions for a kind of work, such as writing release notes or a migration, which an
        agent uses when its description fits. A project takes an optional one with{" "}
        <code>skills: [org://&lt;name&gt;]</code>. Skills in a repository's own{" "}
        <code>.claude/skills</code> need nothing here.
      </>
    ),
    empty: "No skills yet.",
    textLabel: "The instructions, in Markdown",
    placeholder: "# Release notes\n\nGroup the changes by feature…",
    requiredLabel: (group) =>
      `Required: the agents of every project${group ? ` in ${group}` : ""} may use it.`,
  },
};

/** The project group whose part of the policies are shown, or undefined for what all projects get. */
const Scope = createContext<string | undefined>(undefined);

/** What the organization gives all of its projects, and those of each project group. */
/** The parts of the policies, one tab each; Compliance only for all projects. */
export const POLICY_PARTS = [
  { id: "guidance", label: "Guidance" },
  { id: "tools", label: "Tools and models" },
  { id: "spending", label: "Spending" },
  { id: "guardrails", label: "Guardrails" },
  { id: "compliance", label: "Compliance" },
] as const;
export type PolicyPart = (typeof POLICY_PARTS)[number]["id"];

/** Which tab has a section, so that a link to it, such as from the search, opens that tab. */
export const PART_OF: Record<string, PolicyPart> = {
  "principles-title": "guidance",
  "skills-title": "guidance",
  "models-title": "tools",
  "mcp-title": "tools",
  "registries-title": "tools",
  "budget-title": "spending",
  "costs-all-title": "spending",
  "runs-title": "spending",
  "project-runs-title": "spending",
  "autonomy-title": "guardrails",
  "minimum-title": "guardrails",
  "stages-title": "guardrails",
  "flows-title": "guardrails",
  "flow-policy-title": "guardrails",
  "exceptions-title": "guardrails",
  "compliance-title": "compliance",
};

const route = getRouteApi("/policies");

/** The address of a tab for a scope: the defaults (Guidance, all projects) left out. */
const policySearch = (part: PolicyPart, scope: string | undefined) => ({
  ...(part !== "guidance" && { part }),
  ...(scope !== undefined && { scope }),
});

export function PoliciesPage() {
  const { data: session } = useQuery(sessionQuery);
  const policies = useQuery(policiesQuery);
  const search = route.useSearch();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const navigate = useNavigate({ from: "/policies" });
  const scope: string | "new" | undefined = search.scope;
  const setScope = (value: string | undefined) =>
    void navigate({ search: (was) => policySearch(was.part ?? "guidance", value) });
  const admin = session?.role === "admin";
  const changeable = admin && policies.data?.changeable === true;
  const group =
    scope === undefined || scope === "new"
      ? undefined
      : policies.data?.groups.find(({ name }) => name === scope);
  const content = group ?? policies.data;
  // A group's maintainer changes its flows, library stages and flow policy.
  const maintained =
    group !== undefined &&
    policies.data?.changeable === true &&
    (policies.data.maintains ?? []).includes(group.name);
  const parts = POLICY_PARTS.filter(({ id }) => id !== "compliance" || group === undefined);
  const wanted = PART_OF[hash] ?? search.part ?? "guidance";
  const part = parts.some(({ id }) => id === wanted) ? wanted : "guidance";

  return (
    <>
      <PageHeader
        title="Policies"
        description="The rules and the help your organization gives the agents of its projects: for all projects, or for a project group such as those that handle payments."
        docs="web.md#policies"
      />
      <nav aria-label="Parts of the policies" className="-mt-1 mb-5 border-b">
        <ul className="-mb-px flex gap-5 overflow-x-auto whitespace-nowrap text-sm">
          {parts.map(({ id, label }) => (
            <li key={id}>
              <Link
                to="/policies"
                search={policySearch(id, scope)}
                // Which tab is open, the page says: Guidance's address is part of every other's.
                activeOptions={{ exact: true, includeSearch: true, includeHash: true }}
                activeProps={{}}
                aria-current={id === part ? "page" : undefined}
                className={cn(
                  "inline-block border-transparent border-b-2 pb-2.5 text-muted-foreground hover:text-foreground",
                  "aria-[current=page]:border-primary aria-[current=page]:font-medium aria-[current=page]:text-foreground",
                )}
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {policies.isError && (
        <Message error>Cannot load the policies: {policies.error.message}</Message>
      )}
      {policies.data && !policies.data.changeable && admin && (
        <Message>
          nightmill.yaml sets the policies, or locks the settings: change them there.
        </Message>
      )}
      {policies.data && (
        <fieldset className="mb-6 flex flex-wrap items-center gap-2">
          <legend className="sr-only">Applies to</legend>
          <span aria-hidden="true" className="mr-1 text-muted-foreground text-sm">
            Applies to
          </span>
          <ScopeButton current={scope} value={undefined} onSelect={setScope}>
            All projects
          </ScopeButton>
          {policies.data.groups.map(({ name }) => (
            <ScopeButton key={name} current={scope} value={name} onSelect={setScope}>
              {name}
            </ScopeButton>
          ))}
          {changeable && (
            <ScopeButton current={scope} value="new" onSelect={setScope}>
              New project group…
            </ScopeButton>
          )}
        </fieldset>
      )}
      {policies.data && scope === "new" && (
        <GroupForm
          projects={policies.data.projects}
          taken={policies.data.groups.map(({ name }) => name)}
          onDone={(name) => setScope(name)}
        />
      )}
      {policies.data && content && scope !== "new" && (
        <Scope.Provider value={group?.name} key={group?.name ?? ""}>
          {group && (
            <GroupHeader
              group={group}
              projects={policies.data.projects}
              changeable={changeable}
              onRemoved={() => setScope(undefined)}
            />
          )}
          {part === "guidance" && (
            <>
              <p className="mb-6 max-w-3xl text-muted-foreground text-sm">
                A <strong>required</strong> entry goes to every project it is for; a project takes
                the others by name, or all of them with <code>extends: org://defaults</code> in its{" "}
                <code>factory.yaml</code>. Every change is a new version of the settings, and
                nightmill restarts to apply it.
              </p>
              <Section kind="principles" entries={content.principles} changeable={changeable} />
              <Section kind="skills" entries={content.skills} changeable={changeable} />
            </>
          )}
          {part === "tools" && (
            <>
              {group ? (
                <ModelsSection
                  group={group.name}
                  models={content.models}
                  inherited={policies.data.models}
                  changeable={changeable}
                />
              ) : (
                <p className="mb-8 max-w-2xl text-muted-foreground text-sm">
                  The models projects may use, and their default models, are set under{" "}
                  <Link to="/models" className="underline">
                    Models
                  </Link>
                  ; a project group can narrow them here.
                </p>
              )}
              <McpSection servers={content.mcp} changeable={changeable} />
              <RegistriesSection registries={content.registries ?? []} changeable={changeable} />
            </>
          )}
          {part === "spending" && (
            <>
              <BudgetSection budget={content.budget} changeable={changeable} />
              <CostRulesSection
                costs={content.costs}
                group={group?.name}
                changeable={changeable}
                inherited={
                  group
                    ? {
                        ticketUsd: inheritedRule(policies.data, "ticketUsd"),
                        unusual: inheritedRule(policies.data, "unusual"),
                      }
                    : {
                        ticketUsd: {
                          value: policies.data.costDefaults.ticketUsd,
                          from: "the default",
                        },
                        unusual: { value: policies.data.costDefaults.unusual, from: "the default" },
                      }
                }
              />
              {scope === undefined && (
                <ProjectCosts policies={policies.data} changeable={changeable} />
              )}
              <RunsSection runs={content.runs} changeable={changeable} />
              {scope === undefined && (
                <ProjectRuns policies={policies.data} changeable={changeable} />
              )}
            </>
          )}
          {part === "guardrails" && (
            <>
              <AutonomySection
                key={JSON.stringify(content.autonomy)}
                rules={content.autonomy ?? {}}
                defaults={
                  group
                    ? {
                        ...policies.data.autonomyDefaults,
                        ...Object.fromEntries(
                          Object.entries(policies.data.autonomy ?? {}).filter(
                            ([, value]) => value !== undefined,
                          ),
                        ),
                      }
                    : policies.data.autonomyDefaults
                }
                group={group?.name}
                changeable={changeable}
              />
              <MinimumSection
                minimum={content.minimum}
                limited={group ? [] : policies.data.limited}
                builtinStages={policies.data.builtinStages}
                libraryStages={[
                  ...new Set([
                    ...(policies.data.stages ?? []).map(({ name }) => name),
                    ...(group ? (content.stages ?? []).map(({ name }) => name) : []),
                  ]),
                ].sort()}
                changeable={changeable}
              />
              {scope === undefined && (
                <StagePacksSection packs={policies.data.packs ?? []} changeable={changeable} />
              )}
              {scope === undefined && (
                <CheckRegistriesSection
                  registries={policies.data.checkRegistries ?? []}
                  changeable={changeable}
                />
              )}
              <StageLibrarySection
                stages={content.stages ?? []}
                group={group?.name}
                changeable={changeable || maintained}
              />
              <FlowPolicySection
                key={`${group?.name ?? ""} ${JSON.stringify(content.flowPolicy ?? null)}`}
                policy={content.flowPolicy ?? null}
                flows={uniqueRefs([
                  ...[...(policies.data.flows ?? []), ...(group ? (content.flows ?? []) : [])]
                    .filter((flow) => flow.versions.length > 0)
                    .map((flow) => ({ ref: `org://${flow.name}`, title: flow.title ?? flow.name })),
                  ...(policies.data.builtinFlows ?? []).map((flow) => ({
                    ref: `nightmill://${flow.name}`,
                    title: flow.title,
                  })),
                ])}
                group={group?.name}
                changeable={changeable || maintained}
              />
              <FlowLibrarySection
                flows={content.flows ?? []}
                library={uniqueNames([
                  ...(policies.data.stages ?? []).map(({ name }) => name),
                  ...(group ? (content.stages ?? []).map(({ name }) => name) : []),
                ])}
                builtinStages={policies.data.builtinStages ?? []}
                builtin={group ? [] : (policies.data.builtinFlows ?? [])}
                group={group?.name}
                changeable={changeable || maintained}
              />
              {scope === undefined && (
                <ExceptionsSection
                  exceptions={policies.data.exceptions ?? []}
                  projects={policies.data.projects}
                  changeable={changeable}
                />
              )}
            </>
          )}
          {part === "compliance" && <ComplianceSection />}
        </Scope.Provider>
      )}
    </>
  );
}

/** For a group: what all projects have, else the default. */
function inheritedRule(policies: PoliciesView, key: "ticketUsd" | "unusual") {
  const value = policies.costs[key];
  return value === undefined
    ? { value: policies.costDefaults[key], from: "the default" }
    : { value, from: "as for all projects" };
}

/** One project's own cost rules, chosen from the list. */
function ProjectCosts({ policies, changeable }: { policies: PoliciesView; changeable: boolean }) {
  const [slug, setSlug] = useState(policies.projects[0]);
  if (slug === undefined) return null;
  return (
    <div className="mb-8">
      <label className="mb-2 flex items-center gap-2 text-sm">
        Costs of the project
        <select
          value={slug}
          onChange={({ target }) => setSlug(target.value)}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          {policies.projects.map((project) => (
            <option key={project} value={project}>
              {project}
              {policies.projectCosts[project] ? " (own rules)" : ""}
            </option>
          ))}
        </select>
      </label>
      <CostRulesSection
        key={slug}
        title={`Costs of a ticket in ${slug}`}
        project={slug}
        costs={policies.projectCosts[slug] ?? {}}
        inherited={undefined}
        changeable={changeable}
      />
    </div>
  );
}

/** A project's own limit of runs at once and priority. */
function ProjectRuns({ policies, changeable }: { policies: PoliciesView; changeable: boolean }) {
  const [slug, setSlug] = useState(policies.projects[0]);
  if (slug === undefined) return null;
  return (
    <div className="mb-8">
      <label className="mb-2 flex items-center gap-2 text-sm">
        Runs of the project
        <select
          value={slug}
          onChange={({ target }) => setSlug(target.value)}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          {policies.projects.map((project) => (
            <option key={project} value={project}>
              {project}
              {policies.projectRuns[project] ? " (own limit)" : ""}
            </option>
          ))}
        </select>
      </label>
      <RunsSection
        key={slug}
        project={slug}
        runs={policies.projectRuns[slug] ?? {}}
        changeable={changeable}
      />
    </div>
  );
}

function ScopeButton({
  current,
  value,
  onSelect,
  children,
}: {
  current: string | undefined;
  value: string | undefined;
  onSelect: (value: string | undefined) => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      className="h-8"
      variant={current === value ? "default" : "outline"}
      aria-pressed={current === value}
      onClick={() => onSelect(value)}
    >
      {children}
    </Button>
  );
}

type Group = PoliciesView["groups"][number];

/** What a project group is for, and its projects. */
function GroupHeader({
  group,
  projects,
  changeable,
  onRemoved,
}: {
  group: Group;
  projects: string[];
  changeable: boolean;
  onRemoved: () => void;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const remove = useMutation({
    mutationFn: () => removePoliciesGroup(group.name),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onRemoved();
    },
  });
  if (editing) {
    return (
      <GroupForm group={group} projects={projects} taken={[]} onDone={() => setEditing(false)} />
    );
  }
  return (
    <Card className="mb-8 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold text-lg">Project group {group.name}</h2>
        {changeable && (
          <span className="ml-auto flex gap-2">
            <Button className="h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
            <Button
              className="h-8"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove the project group ${group.name}, with its principles, skills, MCP servers and minimum gates?`,
                  )
                ) {
                  remove.mutate();
                }
              }}
            >
              Remove
            </Button>
          </span>
        )}
      </div>
      {group.description && <p className="mt-1 text-sm">{group.description}</p>}
      <p className="mt-2 text-muted-foreground text-sm">
        {group.projects.length === 0
          ? "No projects yet."
          : `Its projects: ${group.projects.join(", ")}. They get what all projects get, and what is below; of the minimum gates, the strictest counts.`}
      </p>
      {(group.maintainers ?? []).length > 0 && (
        <p className="mt-1 text-muted-foreground text-sm">
          Maintained by {(group.maintainers ?? []).join(", ")}.
        </p>
      )}
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {remove.error.message}
        </p>
      )}
    </Card>
  );
}

/** Adds a project group, or changes what it is for and its projects. */
function GroupForm({
  group,
  projects,
  taken,
  onDone,
}: {
  group?: Group;
  projects: string[];
  taken: string[];
  onDone: (name: string) => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(group?.name ?? "");
  const save = useMutation({
    mutationFn: (input: {
      name: string;
      description: string;
      projects: string[];
      maintainers: string[];
    }) =>
      setPoliciesGroup(input.name, {
        projects: input.projects,
        maintainers: input.maintainers,
        ...(input.description ? { description: input.description } : {}),
      }),
    onSuccess: async (_, input) => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onDone(input.name);
    },
  });
  const clash = group === undefined && taken.includes(name);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save.mutate({
      name: name.trim(),
      description: String(data.get("description") ?? "").trim(),
      projects: data.getAll("projects").map(String),
      maintainers: String(data.get("maintainers") ?? "")
        .split(/[\s,]+/)
        .map((each) => each.trim())
        .filter(Boolean),
    });
  };
  return (
    <Card className="mb-8 p-4">
      <form onSubmit={submit} className="space-y-4">
        <h2 className="font-semibold text-lg">
          {group ? `Change the project group ${group.name}` : "New project group"}
        </h2>
        {group === undefined && (
          <div className="space-y-2">
            <label htmlFor="group-name" className="block text-sm">
              Name
            </label>
            <Input
              id="group-name"
              value={name}
              onChange={(event) => setName(event.target.value.toLowerCase())}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              maxLength={64}
              placeholder="regulated"
              required
            />
            {clash && (
              <p role="alert" className="text-destructive text-sm">
                There is a project group {name} already.
              </p>
            )}
          </div>
        )}
        <div className="space-y-2">
          <label htmlFor="group-description" className="block text-sm">
            What it is for
          </label>
          <Input
            id="group-description"
            name="description"
            defaultValue={group?.description ?? ""}
            maxLength={500}
            placeholder="Projects that handle payments or personal data"
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="group-maintainers" className="block text-sm">
            Maintainers: they change its flows, library stages and flow policy, never looser than
            for all projects. <code>user:&lt;e-mail address&gt;</code> or{" "}
            <code>group:&lt;group of your sign-in provider&gt;</code>, one per line
          </label>
          <Textarea
            id="group-maintainers"
            name="maintainers"
            rows={2}
            className="font-mono"
            defaultValue={(group?.maintainers ?? []).join("\n")}
            placeholder="user:ada@example.com"
          />
        </div>
        <fieldset className="space-y-1">
          <legend className="mb-1 text-sm">Its projects</legend>
          {projects.length === 0 && (
            <p className="text-muted-foreground text-sm">There are no projects yet.</p>
          )}
          {projects.map((slug) => (
            <label key={slug} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="projects"
                value={slug}
                defaultChecked={group?.projects.includes(slug) ?? false}
              />
              {slug}
            </label>
          ))}
        </fieldset>
        {save.isError && (
          <p role="alert" className="text-destructive text-sm">
            {save.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending || clash}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          <Button type="button" variant="outline" onClick={() => onDone(group?.name ?? "")}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function Section({
  kind,
  entries,
  changeable,
}: {
  kind: PoliciesKind;
  entries: Entry[];
  changeable: boolean;
}) {
  const [editing, setEditing] = useState<Entry | "new">();
  const words = KINDS[kind];
  return (
    <section className="mb-8" aria-labelledby={`${kind}-title`}>
      <h2 id={`${kind}-title`} className="font-semibold text-lg">
        {words.title}
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">{words.intro}</p>
      {editing !== undefined && (
        <EntryForm
          kind={kind}
          entry={editing === "new" ? undefined : editing}
          taken={entries.map(({ name }) => name)}
          onDone={() => setEditing(undefined)}
        />
      )}
      {entries.length === 0 && editing === undefined && (
        <Card className="mb-3 p-4 text-sm">{words.empty}</Card>
      )}
      <div className="space-y-3">
        {entries.map((entry) => (
          <EntryCard
            key={entry.name}
            kind={kind}
            entry={entry}
            changeable={changeable}
            onEdit={() => setEditing(entry)}
          />
        ))}
      </div>
      {changeable && editing === undefined && (
        <Button className="mt-3" onClick={() => setEditing("new")}>
          Add a {words.one}
        </Button>
      )}
    </section>
  );
}

const AUTO_APPROVE = {
  none: "None: a human approves every change",
  low: "Up to low risk",
  medium: "Up to medium risk (no limit)",
} as const;

/** What no project's `factory.yaml` can go below. */
function MinimumSection({
  minimum,
  limited,
  builtinStages,
  libraryStages,
  changeable,
}: {
  minimum: PoliciesView["minimum"];
  limited: PoliciesView["limited"];
  builtinStages: PoliciesView["builtinStages"];
  /** The names of the library's stages it can require. */
  libraryStages: string[];
  changeable: boolean;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: Parameters<typeof setPoliciesMinimum>[0]) =>
      setPoliciesMinimum(value, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["policies"] }),
  });
  const [checks, setChecks] = useState(() =>
    Object.entries(minimum.suites ?? {}).map(([name, suite]) => ({
      name,
      command: suite.command,
      network: suite.network.join(", "),
    })),
  );
  const [limitNetworks, setLimitNetworks] = useState(minimum.networks !== undefined);
  const words = (text: string) =>
    text
      .split(/[\s,]+/)
      .map((word) => word.trim())
      .filter(Boolean);
  const preview = useMutation({
    mutationFn: (value: MinimumChange) => previewPoliciesMinimum(value, group),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate(minimumFrom(event.currentTarget), { onSuccess: () => preview.reset() });
  };
  const minimumFrom = (form: HTMLFormElement): MinimumChange => {
    const data = new FormData(form);
    return {
      gate: data.get("review") === "on" ? "review" : "auto",
      autoApprove: String(data.get("autoApprove")) as PoliciesView["minimum"]["autoApprove"],
      autoMerge: data.get("autoMerge") === "on",
      fixedAgents: data.get("fixedAgents") === "on",
      stages: builtinStages
        .map(({ name }) => name)
        .filter((name) => data.get(`stage-${name}`) === "on"),
      library: libraryStages.filter((name) => data.get(`library-${name}`) === "on"),
      suites: Object.fromEntries(
        checks
          .filter(({ name, command }) => name.trim() !== "" || command.trim() !== "")
          .map(({ name, command, network }) => [
            name.trim(),
            { command: command.trim(), network: words(network) },
          ]),
      ),
      networks: limitNetworks ? words(String(data.get("networks") ?? "")) : null,
    };
  };
  const setCheck = (at: number, field: "name" | "command" | "network", value: string) =>
    setChecks((all) =>
      all.map((each, index) => (index === at ? { ...each, [field]: value } : each)),
    );
  return (
    <section className="mb-8" aria-labelledby="minimum-title">
      <h2 id="minimum-title" className="font-semibold text-lg">
        Minimum gates
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        What no project{group ? ` in ${group}` : ""} can go below, whatever its{" "}
        <code>factory.yaml</code> says. They only make pipelines stricter. High risk always waits
        for a human, and paths that must always count as high risk go under{" "}
        <code>risk.critical</code> in <code>nightmill.yaml</code>.
      </p>
      <Card className="p-4">
        <form onSubmit={submit} className="space-y-4" key={JSON.stringify(minimum)}>
          <fieldset disabled={!changeable} className="space-y-4">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                name="review"
                defaultChecked={minimum.gate === "review"}
                className="mt-1"
              />
              <span>
                <code>auto</code> gates count as <code>review</code>: nothing continues without an
                approval, by a human or by the risk rules below.
              </span>
            </label>
            <div className="space-y-2">
              <label htmlFor="minimum-auto-approve" className="block text-sm">
                The most a project may approve by itself
              </label>
              <select
                id="minimum-auto-approve"
                name="autoApprove"
                defaultValue={minimum.autoApprove}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                {Object.entries(AUTO_APPROVE).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                name="autoMerge"
                defaultChecked={minimum.autoMerge}
                className="mt-1"
              />
              <span>Projects may merge by themselves what passed their last gate.</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                name="fixedAgents"
                defaultChecked={minimum.fixedAgents}
                className="mt-1"
              />
              <span>
                Stages choose only their agent. A <code>factory.yaml</code> picks one of the agents
                under Agents for each stage, but names no <code>model</code> and no{" "}
                <code>models</code> of its own: the agent's model counts, and the company's{" "}
                <code>default</code> for an agent without one. Projects can still add MCP servers
                and skills they may use.
              </span>
            </label>
            <fieldset className="space-y-2">
              <legend className="text-sm">Built-in stages every pipeline has</legend>
              <p className="text-muted-foreground text-sm">
                An agent reviews the work for one concern, or one of nightmill's images checks it,
                and what has to be fixed goes back. Each goes after the last stage that changes
                code, unless the pipeline has it there already.
              </p>
              {builtinStages.map(({ name, title, description }) => (
                <label key={name} className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    name={`stage-${name}`}
                    defaultChecked={minimum.stages.includes(name)}
                    className="mt-1"
                  />
                  <span>
                    {title}: {description} <code>{name}</code>
                  </span>
                </label>
              ))}
            </fieldset>
            {libraryStages.length > 0 && (
              <fieldset className="space-y-2">
                <legend className="text-sm">Stages of the library every pipeline has</legend>
                <p className="text-muted-foreground text-sm">
                  Each goes after the last stage that changes code, with all the settings of the
                  library, unless the pipeline has it there already; edges must lead through it.
                </p>
                {libraryStages.map((name) => (
                  <label key={name} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      name={`library-${name}`}
                      defaultChecked={(minimum.library ?? []).includes(name)}
                    />
                    <code>org://{name}</code>
                  </label>
                ))}
              </fieldset>
            )}
            <fieldset className="space-y-2">
              <legend className="text-sm">Required checks</legend>
              <p className="text-muted-foreground text-sm">
                Commands every pipeline runs, such as secret scanning or licence checks: a shell
                script each, in the project's sandbox, in a stage of their own right after the last
                stage that changes code. If one fails, the work goes back as for failed tests.
              </p>
              {checks.map((check, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own
                <div key={index} className="space-y-2 rounded-md border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label={`Name of check ${index + 1}`}
                      value={check.name}
                      onChange={(event) => setCheck(index, "name", event.target.value)}
                      placeholder="secret-scan"
                      className="w-48"
                      required
                    />
                    <Input
                      aria-label={`Network profiles of check ${index + 1}`}
                      value={check.network}
                      onChange={(event) => setCheck(index, "network", event.target.value)}
                      placeholder="network profiles (optional)"
                      className="w-64"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => setChecks((all) => all.filter((_, at) => at !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                  <Textarea
                    aria-label={`Command of check ${index + 1}`}
                    value={check.command}
                    onChange={(event) => setCheck(index, "command", event.target.value)}
                    placeholder="gitleaks detect --no-banner"
                    className="font-mono text-xs"
                    rows={2}
                    required
                  />
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                onClick={() => setChecks((all) => [...all, { name: "", command: "", network: "" }])}
              >
                Add a check
              </Button>
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="text-sm">Network profiles</legend>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={limitNetworks}
                  onChange={(event) => setLimitNetworks(event.target.checked)}
                  className="mt-1"
                />
                <span>
                  Projects may only use these profiles from <code>nightmill.yaml</code>: a{" "}
                  <code>factory.yaml</code> that names another is not taken.
                </span>
              </label>
              {limitNetworks && (
                <Input
                  aria-label="Allowed network profiles"
                  name="networks"
                  defaultValue={(minimum.networks ?? []).join(", ")}
                  placeholder="npm, pypi"
                />
              )}
            </fieldset>
          </fieldset>
          {save.isError && (
            <p role="alert" className="text-destructive text-sm">
              {save.error.message}
            </p>
          )}
          {preview.isError && (
            <p role="alert" className="text-destructive text-sm">
              {preview.error.message}
            </p>
          )}
          {preview.data && <PreviewList changes={preview.data.preview} />}
          {changeable && (
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save the minimum"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={preview.isPending}
                onClick={(event) => {
                  const form = event.currentTarget.form;
                  if (form) preview.mutate(minimumFrom(form));
                }}
              >
                {preview.isPending ? "Checking the projects…" : "Preview"}
              </Button>
            </div>
          )}
        </form>
      </Card>
      {limited.length > 0 && (
        <div className="mt-3 text-sm">
          <p className="font-medium">What they change now</p>
          <ul className="mt-1 list-disc pl-5 text-muted-foreground">
            {limited.flatMap(({ project, notes }) =>
              notes.map((note) => (
                <li key={`${project} ${note}`}>
                  {project}: {note}
                </li>
              )),
            )}
          </ul>
        </div>
      )}
    </section>
  );
}

/** What a change of the policies would do: each project it changes, before and after. */
function PreviewList({ changes }: { changes: PoliciesPreviewView[] }) {
  if (changes.length === 0) {
    return (
      <p role="status" className="text-sm">
        It changes no project.
      </p>
    );
  }
  return (
    <div role="status" className="space-y-2 text-sm">
      <p className="font-medium">What it would change (nothing is saved yet)</p>
      <ul className="space-y-2">
        {changes.map(({ project, before, after }) => (
          <li key={project}>
            <strong>{project}</strong>
            {after.problem !== null && before.problem === null ? (
              <span className="text-destructive">: would stop, {after.problem}</span>
            ) : after.problem === null && before.problem !== null ? (
              <span>: could work again</span>
            ) : null}
            <ul className="list-disc pl-5 text-muted-foreground">
              {after.notes
                .filter((note) => !before.notes.includes(note))
                .map((note) => (
                  <li key={`+${note}`}>{note}</li>
                ))}
              {before.notes
                .filter((note) => !after.notes.includes(note))
                .map((note) => (
                  <li key={`-${note}`} className="line-through">
                    {note}
                  </li>
                ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** MCP servers every project may name, besides its own. */
function McpSection({ servers, changeable }: { servers: string[]; changeable: boolean }) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (servers: string[]) => setPoliciesMcp(servers, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("servers") ?? "");
    save.mutate(text.split(/[\s,]+/).filter((name) => name !== ""));
  };
  return (
    <section className="mb-8" aria-labelledby="mcp-title">
      <h2 id="mcp-title" className="font-semibold text-lg">
        MCP servers
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Servers every project{group ? ` in ${group}` : ""} may name for its stages, as{" "}
        <code>mcp: [&lt;name&gt;]</code>, besides those its own <code>mcp</code> in{" "}
        <code>nightmill.yaml</code> allows. How to reach them, and which of their tools runs may
        call, stays in <code>egress.json</code>.
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="space-y-3">
            <label htmlFor="mcp-servers" className="block text-sm">
              Names, as in <code>egress.json</code>, separated by spaces or commas
            </label>
            <Input
              id="mcp-servers"
              name="servers"
              defaultValue={servers.join(", ")}
              pattern="[a-z0-9, -]*"
            />
            {save.isError && (
              <p role="alert" className="text-destructive text-sm">
                {save.error.message}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          {servers.length === 0
            ? "None: each project may use only those its own entry allows."
            : servers.map((name) => <Badge key={name}>{name}</Badge>)}
          {changeable && (
            <Button className="ml-auto h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
          )}
        </Card>
      )}
    </section>
  );
}

/** Private package registries the runs of every project may read, besides its own. */
/** Where group maintainers' checks may take their images from: for all projects only. */
function CheckRegistriesSection({
  registries,
  changeable,
}: {
  registries: string[];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (list: string[]) => setCheckRegistries(list),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("check-registries") ?? "");
    save.mutate(text.split(/[\s,]+/).filter((name) => name !== ""));
  };
  return (
    <section className="mb-8" aria-labelledby="check-registries-title">
      <h2 id="check-registries-title" className="font-semibold text-lg">
        Registries for checks
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        A <code>check</code> stage runs an image on the projects' code. Administrators choose any
        image; a project group's maintainers only images from these registries, or paths in them,
        pinned by their digest.
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="space-y-3">
            <label htmlFor="check-registries-list" className="block text-sm">
              Registries or paths, such as ghcr.io/acme/, separated by spaces or commas
            </label>
            <Input
              id="check-registries-list"
              name="check-registries"
              defaultValue={registries.join(", ")}
            />
            {save.isError && (
              <p role="alert" className="text-destructive text-sm">
                {save.error.message}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          {registries.length === 0
            ? "None: only administrators add checks."
            : registries.map((name) => <Badge key={name}>{name}</Badge>)}
          {changeable && (
            <Button className="ml-auto h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
          )}
        </Card>
      )}
    </section>
  );
}

function RegistriesSection({
  registries,
  changeable,
}: {
  registries: string[];
  changeable: boolean;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (names: string[]) => setPoliciesRegistries(names, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("registries") ?? "");
    save.mutate(text.split(/[\s,]+/).filter((name) => name !== ""));
  };
  return (
    <section className="mb-8" aria-labelledby="registries-title">
      <h2 id="registries-title" className="font-semibold text-lg">
        Package registries
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Private registries, such as a company's npm or PyPI, that the runs of every project
        {group ? ` in ${group}` : ""} may read through the egress proxy, with its credential and
        only to read; besides those its own <code>registries</code> in <code>nightmill.yaml</code>{" "}
        allows. Their addresses and credentials are set up under{" "}
        <Link to="/registries" hash="package-registries" className="underline">
          Agents → Registries
        </Link>{" "}
        or in the egress proxy's <code>egress.json</code>. Only runs of stages that may use the
        network get them.
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="space-y-3">
            <label htmlFor="registries-names" className="block text-sm">
              Names, as in Registries, separated by spaces or commas
            </label>
            <Input
              id="registries-names"
              name="registries"
              defaultValue={registries.join(", ")}
              pattern="[a-z0-9, -]*"
            />
            {save.isError && (
              <p role="alert" className="text-destructive text-sm">
                {save.error.message}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          {registries.length === 0
            ? "None: each project may read only those its own entry allows."
            : registries.map((name) => <Badge key={name}>{name}</Badge>)}
          {changeable && (
            <Button className="ml-auto h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
          )}
        </Card>
      )}
    </section>
  );
}

/** What all projects, or a group's projects, may spend together; alerts go to the channels. */
function BudgetSection({
  budget,
  changeable,
}: {
  budget: PoliciesView["budget"];
  changeable: boolean;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (value: Parameters<typeof setPoliciesBudget>[0]) => setPoliciesBudget(value, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const usd = (name: string) => {
      const text = String(form.get(name) ?? "").trim();
      return text === "" ? null : Number(text);
    };
    save.mutate({
      dayUsd: usd("dayUsd"),
      monthUsd: usd("monthUsd"),
      alerts: String(form.get("alerts") ?? "")
        .split(/[\s,%]+/)
        .filter(Boolean)
        .map(Number),
    });
  };
  const usd = (value: number) => `$${value.toLocaleString("en-US")}`;
  return (
    <section className="mb-8" aria-labelledby="budget-title">
      <h2 id="budget-title" className="font-semibold text-lg">
        Budget
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        What {group ? `all projects in ${group}` : "all projects"} may spend on models together, per
        day and month in UTC, besides each project&apos;s own budget. Once it is used up, no new run
        starts until the next day or month. The notification channels for budgets hear when the
        spending reaches each alert.
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="flex flex-wrap items-end gap-4">
            <div className="space-y-2">
              <label htmlFor="budget-day" className="block text-sm">
                Per day (USD)
              </label>
              <Input
                id="budget-day"
                name="dayUsd"
                type="number"
                min={0.01}
                step="any"
                defaultValue={budget?.dayUsd ?? ""}
                placeholder="no limit"
                className="w-32"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="budget-month" className="block text-sm">
                Per month (USD)
              </label>
              <Input
                id="budget-month"
                name="monthUsd"
                type="number"
                min={0.01}
                step="any"
                defaultValue={budget?.monthUsd ?? ""}
                placeholder="no limit"
                className="w-32"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="budget-alerts" className="block text-sm">
                Alerts at (%)
              </label>
              <Input
                id="budget-alerts"
                name="alerts"
                defaultValue={(budget?.alerts ?? [80, 100]).join(", ")}
                pattern="[0-9, %]*"
                className="w-32"
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
            {save.isError && (
              <p role="alert" className="w-full text-destructive text-sm">
                {save.error.message}
              </p>
            )}
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          <span>
            {budget === null
              ? "No budget"
              : [
                  budget.dayUsd != null && `${usd(budget.dayUsd)} a day`,
                  budget.monthUsd != null && `${usd(budget.monthUsd)} a month`,
                  budget.alerts.length > 0 &&
                    `alerts at ${budget.alerts.map((percent) => `${percent}%`).join(", ")}`,
                ]
                  .filter(Boolean)
                  .join(", ")}
          </span>
          {changeable && (
            <Button className="ml-auto h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
          )}
        </Card>
      )}
    </section>
  );
}

const PRIORITY_LABEL = { high: "High", normal: "Normal", low: "Low" } as const;

/** How many runs at once, and whose runs a free runner takes first. */
function RunsSection({
  runs,
  changeable,
  project,
}: {
  runs: RunRules;
  changeable: boolean;
  /** A project's own: before its groups' and the policies'. */
  project?: string;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (value: Parameters<typeof setPoliciesRuns>[0]) =>
      project ? setProjectRuns(project, value) : setPoliciesRuns(value, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const max = String(form.get("max") ?? "").trim();
    const priority = String(form.get("priority") ?? "");
    save.mutate({
      max: max === "" ? null : Number(max),
      priority: priority === "" ? null : (priority as keyof typeof PRIORITY_LABEL),
    });
  };
  const limit = group ? `all projects in ${group} together` : "each project";
  const title = project ? `Runs at once in ${project}` : "Runs at once";
  const titleId = project ? "project-runs-title" : "runs-title";
  const prefix = project ? "project-runs-" : "runs-";
  return (
    <section className={project ? "mb-4" : "mb-8"} aria-labelledby={titleId}>
      <h2 id={titleId} className={project ? "font-medium" : "font-semibold text-lg"}>
        {title}
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        {project
          ? `The project's own limit and priority, before those of its groups and of all projects. Empty: as theirs.`
          : `So that one project cannot keep all runners busy: how many runs ${limit} may have at once, and whose runs a free runner takes first. Runs beyond the limit wait, and start once one is free. Among those of the same priority, projects with fewer runs at work go first.`}
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="flex flex-wrap items-end gap-4">
            <div className="space-y-2">
              <label htmlFor={`${prefix}max`} className="block text-sm">
                At most at once
              </label>
              <Input
                id={`${prefix}max`}
                name="max"
                type="number"
                min={1}
                max={1000}
                defaultValue={runs.max ?? ""}
                placeholder="no limit"
                className="w-32"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor={`${prefix}priority`} className="block text-sm">
                Priority
              </label>
              <select
                id={`${prefix}priority`}
                name="priority"
                defaultValue={runs.priority ?? ""}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                <option value="">
                  {project ? "As its groups'" : group ? "As for all projects" : "Normal"}
                </option>
                {Object.entries(PRIORITY_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
            {save.isError && (
              <p role="alert" className="w-full text-destructive text-sm">
                {save.error.message}
              </p>
            )}
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          <span>
            {runs.max === undefined ? "No limit" : `At most ${runs.max} at once`}
            {runs.priority && `, priority ${runs.priority}`}
          </span>
          {changeable && (
            <Button className="ml-auto h-8" variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
          )}
        </Card>
      )}
    </section>
  );
}

function EntryCard({
  kind,
  entry,
  changeable,
  onEdit,
}: {
  kind: PoliciesKind;
  entry: Entry;
  changeable: boolean;
  onEdit: () => void;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removePoliciesEntry(kind, entry.name, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["policies"] }),
  });
  const reference = `org://${entry.name}`;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{entry.name}</h3>
        {entry.required ? (
          <Badge tone="info">{`required: every project${group ? ` in ${group}` : ""}`}</Badge>
        ) : (
          <Badge>
            optional: <code>{reference}</code>
          </Badge>
        )}
        {changeable && (
          <span className="ml-auto flex gap-2">
            <Button className="h-8" variant="outline" onClick={onEdit}>
              Change…
            </Button>
            <Button
              className="h-8"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${entry.name}? A project that names ${reference} stops until its factory.yaml no longer does.`,
                  )
                ) {
                  remove.mutate();
                }
              }}
            >
              Remove
            </Button>
          </span>
        )}
      </div>
      {entry.description && <p className="mt-1 text-sm">{entry.description}</p>}
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap font-sans text-muted-foreground text-sm">
        {entry.text}
      </pre>
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {remove.error.message}
        </p>
      )}
    </Card>
  );
}

function EntryForm({
  kind,
  entry,
  taken,
  onDone,
}: {
  kind: PoliciesKind;
  entry: Entry | undefined;
  taken: string[];
  onDone: () => void;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const words = KINDS[kind];
  const [name, setName] = useState(entry?.name ?? "");
  const save = useMutation({
    mutationFn: (input: { name: string } & Omit<Entry, "name">) => {
      const { name: entryName, ...body } = input;
      return setPoliciesEntry(kind, entryName, body, group);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onDone();
    },
  });
  const clash = entry === undefined && taken.includes(name);
  const id = (field: string) => `${kind}-${field}`;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save.mutate({
      name: name.trim(),
      text: String(data.get("text") ?? ""),
      required: data.get("required") === "on",
      ...(kind === "skills" ? { description: String(data.get("description") ?? "") } : {}),
    });
  };

  return (
    <Card className="mb-3 p-4">
      <form onSubmit={submit} className="space-y-4">
        <h3 className="font-medium">{entry ? `Change ${entry.name}` : `Add a ${words.one}`}</h3>
        {entry === undefined && (
          <div className="space-y-2">
            <label htmlFor={id("name")} className="block text-sm">
              Name
            </label>
            <Input
              id={id("name")}
              value={name}
              onChange={(event) => setName(event.target.value.toLowerCase())}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              maxLength={64}
              aria-describedby={id("name-hint")}
              required
            />
            <p id={id("name-hint")} className="text-muted-foreground text-xs">
              Lowercase letters, digits and dashes; projects name it as org://
              {name || "<name>"}.
            </p>
            {clash && (
              <p role="alert" className="text-destructive text-sm">
                There is a {words.one} {name} already: change that one instead.
              </p>
            )}
          </div>
        )}
        {kind === "skills" && (
          <div className="space-y-2">
            <label htmlFor={id("description")} className="block text-sm">
              When to use it
            </label>
            <Input
              id={id("description")}
              name="description"
              defaultValue={entry?.description}
              maxLength={1024}
              placeholder="When release notes are asked for, or a release is prepared."
              aria-describedby={id("description-hint")}
              required
            />
            <p id={id("description-hint")} className="text-muted-foreground text-xs">
              The agent reads this to decide whether the skill fits the work at hand.
            </p>
          </div>
        )}
        <div className="space-y-2">
          <label htmlFor={id("text")} className="block text-sm">
            {words.textLabel}
          </label>
          <Textarea
            id={id("text")}
            name="text"
            defaultValue={entry?.text}
            rows={12}
            placeholder={words.placeholder}
            required
          />
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="required"
            defaultChecked={entry?.required ?? false}
            className="mt-1"
          />
          <span>{words.requiredLabel(group)}</span>
        </label>
        {save.isError && (
          <p role="alert" className="text-destructive text-sm">
            {save.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending || clash}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          <Button type="button" variant="outline" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** Each flow once, the last of a name: a group's before the company's. */
/** Each name once, in order. */
function uniqueNames(names: string[]): string[] {
  return [...new Set(names)].sort();
}

function uniqueRefs(flows: { ref: string; title: string }[]) {
  return [...new Map(flows.map((flow) => [flow.ref, flow])).values()];
}
