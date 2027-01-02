import type { ProjectView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Bot,
  FlaskConical,
  Gauge,
  GitMerge,
  Hand,
  type LucideIcon,
  Megaphone,
  Rocket,
  ScanSearch,
  ShieldCheck,
  UserCheck,
  Webhook,
} from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { ExternalLink } from "../components/external-link.js";
import { FlowEditor } from "../components/flow/editor.js";
import { PictureOf } from "../components/flow/shown.js";
import { Flow, FlowStep, StepNumber } from "../components/flow.js";
import { Message } from "../components/message.js";
import { ModelSelect } from "../components/model-select.js";
import { PageHeader } from "../components/page-header.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  changeProject,
  checkProjectFlow,
  checkReadiness,
  type FactoryChange,
  ownFlow,
  type PipelineView,
  type ProjectChange,
  type ProjectSettingsView,
  policiesQuery,
  projectSettingsQuery,
  projectsQuery,
  proposeFactory,
  type RoleView,
  readinessTickets,
  removeProject,
  repositoriesQuery,
  restoreAutonomy,
  rolesQuery,
  sessionQuery,
} from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import type { FlowDraft } from "../lib/flow-model.js";
import { formatCost, formatDateTime } from "../lib/format.js";
import { PRESETS, type PresetName, presetOf } from "../lib/presets.js";
import { matchesSearch, SEARCH_PROJECTS_FROM } from "../lib/project-search.js";
import { ProjectsInFile } from "./new-project.js";
import { GATE_KINDS, titleOf } from "./roles-editor.js";
import {
  isOwnTracker,
  OWN_TRACKERS,
  storeTrackerToken,
  TrackerFields,
  type TrackerValues,
  trackerSettings,
} from "./tracker-fields.js";

const GATES: Record<string, string> = {
  auto: "goes on by itself",
  review: "waits for a review",
  manual: "a person does it",
};

const TRACKERS: Record<string, string> = {
  git: "Markdown files in the repository",
  github: "GitHub issues with the label nightmill",
  gitlab: "GitLab issues with the label nightmill",
  jira: "Jira issues",
  linear: "Linear issues",
};

/** Where a file of the repository is shown, on GitHub, GitLab or Bitbucket. */
function fileUrl(project: ProjectSettingsView, path: string) {
  if (project.scm === "gitlab") return `${project.url}/-/blob/HEAD/${path}`;
  if (project.scm === "bitbucket") return `${project.url}/src/HEAD/${path}`;
  return `${project.url}/blob/HEAD/${path}`;
}

/** The projects, with what nightmill keeps of each and how each works. */
export function ProjectsPage() {
  const { data: session } = useQuery(sessionQuery);
  const settings = useQuery({ ...projectSettingsQuery, enabled: session?.role === "admin" });
  const projects = useQuery(projectsQuery);
  const [query, setQuery] = useState("");
  if (session?.role !== "admin") {
    return <Message>Only an administrator can set up projects.</Message>;
  }
  const activity = new Map(projects.data?.projects.map((project) => [project.slug, project]));
  const all = settings.data?.projects ?? [];
  const shown = all.filter((project) =>
    matchesSearch(
      [
        project.name,
        project.slug,
        project.repository,
        project.tracker.plugin,
        ...project.repositories.map((each) => each.repository),
        ...Object.values(project.roles).flat(),
      ],
      query,
    ),
  );
  return (
    <>
      <PageHeader
        title="Projects"
        description="The repositories nightmill works on, with their tickets, budget and who decides. How a project works is in its repository's factory.yaml."
        docs="web.md#projects"
      />
      {settings.isError && (
        <Message error>Cannot load the projects: {settings.error.message}</Message>
      )}
      {settings.data && (
        <div className="space-y-4">
          {settings.data.source === "file" && (
            <Card className="max-w-2xl p-4 text-sm">
              <ProjectsInFile />
            </Card>
          )}
          {settings.data.projects.length === 0 && <p>No project yet.</p>}
          {all.length >= SEARCH_PROJECTS_FROM && (
            <div className="flex max-w-2xl flex-wrap items-center gap-3">
              <Input
                type="search"
                aria-label="Search the projects"
                placeholder="Search by name, repository or member"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="max-w-sm"
              />
              {query.trim() !== "" && (
                <span role="status" className="text-muted-foreground text-sm">
                  {shown.length} of {all.length}
                </span>
              )}
            </div>
          )}
          {all.length > 0 && shown.length === 0 && (
            <p className="text-muted-foreground text-sm">No project matches “{query.trim()}”.</p>
          )}
          {shown.map((project) => (
            <ProjectCard
              key={project.slug}
              project={project}
              activity={activity.get(project.slug)}
              changeable={settings.data.changeable}
            />
          ))}
          {settings.data.changeable && (
            <p className="text-sm">
              <Link to="/setup" className="text-primary underline underline-offset-4">
                Add a project
              </Link>{" "}
              under Setup.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function ProjectCard({
  project,
  activity,
  changeable,
}: {
  project: ProjectSettingsView;
  activity: ProjectView | undefined;
  changeable: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const roles = useQuery(rolesQuery).data?.roles;
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeProject(project.slug),
    onSuccess: () => client.invalidateQueries({ queryKey: projectSettingsQuery.queryKey }),
  });
  const open = Object.entries(activity?.tickets ?? {})
    .filter(([status]) => status !== "done" && status !== "cancelled")
    .reduce((sum, [, count]) => sum + (count ?? 0), 0);
  const budget = [
    project.budget?.dayUsd !== undefined && `$${project.budget.dayUsd} a day`,
    project.budget?.monthUsd !== undefined && `$${project.budget.monthUsd} a month`,
  ].filter(Boolean);
  const projectRoles = Object.entries(project.roles);

  return (
    <Card aria-labelledby={`project-${project.slug}`} role="region" className="p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={`project-${project.slug}`} className="font-medium text-base">
          {project.name ?? project.slug}
          {project.name && (
            <span className="font-normal text-muted-foreground"> · {project.slug}</span>
          )}
        </h2>
        {changeable && !editing && !remove.isSuccess && (
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setSaved(false);
                setEditing(true);
              }}
            >
              Change
            </Button>
            <Button
              variant="ghost"
              disabled={remove.isPending}
              onClick={() => {
                const sure = window.confirm(
                  `Remove ${project.name ?? project.slug}? nightmill stops working on it. Its tickets, runs and costs stay, and continue if you add it again; the repository stays as it is.`,
                );
                if (sure) remove.mutate();
              }}
            >
              Remove
            </Button>
          </div>
        )}
      </div>
      {remove.isError && (
        <p role="alert" className="mb-3 text-destructive">
          {remove.error.message}
        </p>
      )}
      {remove.isSuccess && (
        <p role="status" className="mb-3">
          Removed. nightmill restarts to apply it.
        </p>
      )}
      <p className="mb-3">
        <ExternalLink href={project.url}>{project.repository}</ExternalLink>
      </p>
      {project.repositories.length > 0 && (
        <p className="mb-3 text-muted-foreground">
          Its agents also read{" "}
          {project.repositories.map((other, index) => (
            <span key={other.name}>
              {index > 0 && ", "}
              <ExternalLink href={other.url}>{other.repository}</ExternalLink> ({other.name}
              {other.write && ", and change it"}
              {other.hidden && ", hidden from agents: only tests and deploys get it"})
            </span>
          ))}
          .
        </p>
      )}
      {project.problem && (
        <p role="alert" className="mb-3 text-destructive">
          nightmill cannot read it: {project.problem}
        </p>
      )}
      {activity?.problem && (
        <p role="alert" className="mb-3 text-destructive">
          nightmill cannot read its tickets since {formatDateTime(activity.problem.since)}:{" "}
          {activity.problem.reason}
        </p>
      )}
      {saved && (
        <p role="status" className="mb-3">
          Saved. nightmill restarts to apply it.
        </p>
      )}
      {editing ? (
        <ProjectForm
          project={project}
          roles={roles}
          onDone={(done) => {
            setEditing(false);
            setSaved(done);
          }}
        />
      ) : (
        <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">Tickets</dt>
          <dd>
            {TRACKERS[project.tracker.plugin] ?? project.tracker.plugin}
            {activity && (
              <span className="text-muted-foreground">
                {" "}
                · {open} open, {formatCost(activity.costMicroUsd)} so far
              </span>
            )}
          </dd>
          <dt className="text-muted-foreground">Budget</dt>
          <dd>{budget.length > 0 ? budget.join(", ") : "no limit"}</dd>
          <dt className="text-muted-foreground">Members</dt>
          <dd>
            {projectRoles.length > 0
              ? projectRoles
                  .map(([name, rules]) => `${titleOf(roles, name)}: ${rules.join(", ")}`)
                  .join("; ")
              : "none: only administrators see it"}
          </dd>
          <dt className="text-muted-foreground">Code host</dt>
          <dd>{project.scm}</dd>
          {activity?.autonomy && (
            <>
              <dt className="text-muted-foreground">Autonomy</dt>
              <dd>
                <Autonomy slug={project.slug} autonomy={activity.autonomy} />
              </dd>
            </>
          )}
        </dl>
      )}
      <Pipeline project={project} />
      <ReadinessCheck slug={project.slug} hasTask={project.pipeline?.readinessTask ?? false} />
    </Card>
  );
}

const rate = (part: number, whole: number) =>
  whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;

/** Whether it approves and merges by itself, what nightmill took away, and the way back. */
function Autonomy({
  slug,
  autonomy,
}: {
  slug: string;
  autonomy: NonNullable<ProjectView["autonomy"]>;
}) {
  const client = useQueryClient();
  const restore = useMutation({
    mutationFn: () => restoreAutonomy(slug),
    onSuccess: () => client.invalidateQueries({ queryKey: projectsQuery.queryKey }),
  });
  const { record, rules } = autonomy;
  const figures = `${record.merged} merged${autonomy.level === "tightened" ? " since" : ` of the last ${record.window}`}: ${rate(record.failures, record.merged)} failed after the merge, ${rate(record.rework, record.merged)} sent back`;
  const limits = [
    rules.failureRate !== null && `more than ${Math.round(rules.failureRate * 100)}% failed`,
    rules.reworkRate !== null && `more than ${Math.round(rules.reworkRate * 100)}% sent back`,
  ].filter(Boolean);
  return (
    <div className="space-y-1">
      {autonomy.level === "tightened" ? (
        <p>
          <Badge tone="warning">tightened</Badge> nightmill no longer merges by itself here, and
          approves less risk by itself, because {autonomy.reason}.
        </p>
      ) : autonomy.level === "earned" ? (
        <p>
          <Badge tone="success">earned</Badge> It approves and merges by itself as its{" "}
          <code>factory.yaml</code> allows, while its changes hold.
        </p>
      ) : (
        <p>A person decides at every gate: its factory.yaml lets it decide nothing by itself.</p>
      )}
      <p className="text-muted-foreground">
        {figures}.
        {limits.length > 0 && autonomy.level !== "none" && ` Tightened at ${limits.join(" or ")}.`}
      </p>
      {autonomy.suggestion && <p>{autonomy.suggestion}</p>}
      {autonomy.level === "tightened" && !restore.isSuccess && (
        <Button
          variant="outline"
          disabled={restore.isPending}
          onClick={() => {
            const sure = window.confirm(
              `Restore the autonomy of ${slug}? It approves and merges by itself again as its factory.yaml allows; tickets merged until now no longer count.`,
            );
            if (sure) restore.mutate();
          }}
        >
          Restore autonomy
        </Button>
      )}
      {restore.isError && (
        <p role="alert" className="text-destructive">
          {restore.error.message}
        </p>
      )}
      {restore.isSuccess && <p role="status">Restored: from its next run on.</p>}
    </div>
  );
}

const LEVELS = { ready: "ready", partly: "partly ready", "not-ready": "not ready yet" } as const;

/** How ready the repository is for agents, on request, and tickets for what is missing. */
function ReadinessCheck({ slug, hasTask }: { slug: string; hasTask: boolean }) {
  const check = useMutation({ mutationFn: () => checkReadiness(slug) });
  const tickets = useMutation({ mutationFn: () => readinessTickets(slug) });
  const readiness = check.data?.readiness;
  const missing = readiness?.findings.filter((finding) => !finding.ok) ?? [];
  return (
    <div className="mt-4 border-t pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">
          Readiness
          {readiness && (
            <span className="font-normal text-muted-foreground">
              {" "}
              · {readiness.score} of 100, {LEVELS[readiness.level]}
            </span>
          )}
        </h3>
        <Button
          variant="outline"
          disabled={check.isPending}
          onClick={() => {
            tickets.reset();
            check.mutate();
          }}
        >
          {readiness ? "Check again" : "Check readiness"}
        </Button>
      </div>
      {!readiness && !check.isError && (
        <p className="text-muted-foreground">
          Whether agents find what they need in the repository: tests, CI, instructions, the
          architecture. Read from its default branch, without running anything.
        </p>
      )}
      {check.isError && (
        <p role="alert" className="text-destructive">
          {check.error.message}
        </p>
      )}
      {readiness && (
        <>
          <ul className="mt-2 space-y-1">
            {readiness.findings.map((finding) => (
              <li key={finding.key}>
                <Badge tone={finding.ok ? "success" : "warning"}>
                  {finding.ok ? "yes" : "not yet"}
                </Badge>{" "}
                {finding.title}: <span className="text-muted-foreground">{finding.detail}</span>
                {finding.advice && <p className="ml-6 text-muted-foreground">{finding.advice}</p>}
              </li>
            ))}
          </ul>
          {missing.length > 0 &&
            (hasTask ? (
              <Button
                className="mt-2"
                variant="outline"
                disabled={tickets.isPending || tickets.isSuccess}
                onClick={() => tickets.mutate()}
              >
                Make tickets of what is missing
              </Button>
            ) : (
              <p className="mt-2 text-muted-foreground">
                To make tickets of what is missing, give the project a task with{" "}
                <code>on: {"{ readiness: true }"}</code> in its <code>factory.yaml</code>.
              </p>
            ))}
          {tickets.isError && (
            <p role="alert" className="text-destructive">
              {tickets.error.message}
            </p>
          )}
          {tickets.data && (
            <p role="status">
              {tickets.data.tickets
                .map((each) =>
                  each.started
                    ? `${each.ticket} started`
                    : `${each.finding}: ${each.reason ?? "not started"}`,
                )
                .join("; ")}
              .
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Pipeline({ project }: { project: ProjectSettingsView }) {
  const { pipeline } = project;
  const [proposing, setProposing] = useState<"settings" | "flow" | false>(false);
  const [proposed, setProposed] = useState<{ pullRequest: string; changes: string[] }>();
  const [drawn, setDrawn] = useState(false);
  return (
    <div className="mt-4 border-t pt-3">
      <h3 className="mb-2 font-medium">
        How it works{" "}
        <span className="font-normal text-muted-foreground">
          from{" "}
          <ExternalLink href={fileUrl(project, project.factory)}>{project.factory}</ExternalLink>
        </span>
      </h3>
      {pipeline === null ? (
        <p className="text-muted-foreground">
          Not known yet: nightmill reads it once the repository has it.
        </p>
      ) : (
        <>
          <p className="mb-3">
            <span className="font-medium">{wayOf(pipeline)}.</span> {summaryOf(pipeline)}
          </p>
          <Flow label={`How ${project.name ?? project.slug} works`}>
            {pipeline.stages.map((stage, index) => (
              <FlowStep key={stage.name} first={index === 0} label={stage.name}>
                <StageCard stage={stage} number={index + 1} />
              </FlowStep>
            ))}
            {!pipeline.stages.some(({ kind }) => kind === "merge") && (
              <FlowStep first={pipeline.stages.length === 0} label="Merge">
                <div className="rounded-lg border border-dashed p-3 sm:w-48 sm:self-stretch">
                  <p className="flex items-center gap-2 font-medium">
                    <StepNumber number={pipeline.stages.length + 1} />
                    <GitMerge aria-hidden="true" className="size-4 text-muted-foreground" />
                    Merge
                  </p>
                  <p className="mt-1">
                    {pipeline.autoMerge
                      ? "nightmill merges the pull request once the checks pass, if no person had to approve. Otherwise a person merges."
                      : "A person merges the pull request. Then the ticket is done."}
                  </p>
                </div>
              </FlowStep>
            )}
          </Flow>
          {pipeline.picture && (
            <div className="mt-3">
              <Button
                className="h-8"
                variant="outline"
                aria-expanded={drawn}
                onClick={() => setDrawn(!drawn)}
              >
                {drawn ? "Hide the picture" : "Show the flow as a picture"}
              </Button>
              {drawn && <PictureOf picture={pipeline.picture} />}
            </div>
          )}
          {followOf(pipeline) && <p className="mt-3">{followOf(pipeline)}</p>}
          {pipeline.flow && (
            <p className="mt-3 text-muted-foreground">
              These are the stages of your organization's flow <code>{pipeline.flow}</code>.
            </p>
          )}
          {(pipeline.flowRules ?? []).length > 0 && (
            <div className="mt-3 text-muted-foreground">
              Some tickets get another flow, by their labels; the first that fits counts:
              <ul className="mt-1 list-disc pl-5">
                {(pipeline.flowRules ?? []).map(({ flow, when, picture }) => (
                  <li key={`${flow} ${when}`}>
                    <code>{flow === "own" ? "the project's own stages" : flow}</code> for tickets
                    with the {when}
                    {picture && (
                      <details className="mt-1">
                        <summary className="cursor-pointer">As a picture</summary>
                        <PictureOf picture={picture} />
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pipeline.tasks.length > 0 && (
            <p className="mt-3 text-muted-foreground">
              It also starts work by itself:{" "}
              <Link to="/tasks" className="text-primary underline underline-offset-4">
                {pipeline.tasks.join(", ")}
              </Link>
              .
            </p>
          )}
          {pipeline.limited.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {pipeline.limited.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {proposed && (
            <div role="status" className="mt-3">
              <p>
                Proposed as a pull request:{" "}
                <ExternalLink href={proposed.pullRequest}>{proposed.pullRequest}</ExternalLink>. It
                counts once it is merged.
              </p>
              <ul className="list-disc pl-5 text-muted-foreground">
                {proposed.changes.map((change) => (
                  <li key={change}>{change}</li>
                ))}
              </ul>
            </div>
          )}
          {proposing === "settings" ? (
            <FactoryForm
              project={project}
              pipeline={pipeline}
              onDone={(done) => {
                setProposing(false);
                setProposed(done);
              }}
            />
          ) : proposing === "flow" ? (
            <ProjectFlowForm
              project={project}
              onDone={(done) => {
                setProposing(false);
                setProposed(done);
              }}
            />
          ) : (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setProposed(undefined);
                  setProposing("settings");
                }}
              >
                Propose changes…
              </Button>
              {pipeline.flow === null && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setProposed(undefined);
                    setProposing("flow");
                  }}
                >
                  Change its flow…
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The project's own flow on the canvas, proposed as a whole as a pull request
 * of factory.yaml, checked as the project would take it while it changes.
 */
function ProjectFlowForm({
  project,
  onDone,
}: {
  project: ProjectSettingsView;
  onDone: (done: { pullRequest: string; changes: string[] } | undefined) => void;
}) {
  const written = useQuery({
    queryKey: ["own-flow", project.slug],
    queryFn: () => ownFlow(project.slug),
    staleTime: 0,
  });
  const policies = useQuery(policiesQuery);
  const [draft, setDraft] = useState<FlowDraft>();
  const [yamlProblem, setYamlProblem] = useState<string>();
  const propose = useMutation({
    mutationFn: (flow: FlowDraft) =>
      proposeFactory(project.slug, {
        flow: { stages: flow.stages, ...(flow.edges !== undefined && { edges: flow.edges }) },
      }),
    onSuccess: (done) => onDone(done),
  });
  if (written.isPending) return <p className="mt-3 text-muted-foreground">Reading its flow…</p>;
  if (written.isError) {
    return (
      <p role="alert" className="mt-3 text-destructive">
        {written.error.message}
      </p>
    );
  }
  if (written.data.takes !== null) {
    return (
      <p className="mt-3">
        It takes the flow <code>{written.data.takes}</code>: change that flow under Policies, or
        write stages of its own.
      </p>
    );
  }
  const shown: FlowDraft = draft ?? {
    stages: written.data.stages,
    ...(written.data.edges !== null && { edges: written.data.edges }),
  };
  const groups = (policies.data?.groups ?? []).filter((group) =>
    group.projects.includes(project.slug),
  );
  return (
    <Card className="mt-3 p-4">
      <h4 className="mb-2 font-medium">Its flow, as a pull request of {project.factory}</h4>
      <FlowEditor
        value={shown}
        onChange={setDraft}
        check={(flow) => checkProjectFlow(project.slug, flow)}
        scope={`project:${project.slug}`}
        library={[
          ...new Set([
            ...(policies.data?.stages ?? []).map(({ name }) => name),
            ...groups.flatMap((group) => (group.stages ?? []).map(({ name }) => name)),
          ]),
        ].sort()}
        builtin={policies.data?.builtinStages ?? []}
        checks={false}
        onYamlProblem={setYamlProblem}
      />
      {(yamlProblem ?? (propose.isError ? propose.error.message : undefined)) && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {yamlProblem ?? propose.error?.message}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button
          disabled={propose.isPending || yamlProblem !== undefined || draft === undefined}
          onClick={() => draft && propose.mutate(draft)}
        >
          Propose as a pull request
        </Button>
        <Button variant="outline" onClick={() => onDone(undefined)}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}

type GateMode = "auto" | "review" | "manual";

/**
 * Gates, models and how much goes in without a person, as a pull request of
 * factory.yaml: the file is the repository's, so its people review it.
 */
function FactoryForm({
  project,
  pipeline,
  onDone,
}: {
  project: ProjectSettingsView;
  pipeline: PipelineView;
  onDone: (proposed: { pullRequest: string; changes: string[] } | undefined) => void;
}) {
  const propose = useMutation({
    mutationFn: (change: FactoryChange) => proposeFactory(project.slug, change),
    onSuccess: onDone,
  });
  const id = (...parts: string[]) => [project.slug, "factory", ...parts].join("-");
  const form = useRef<HTMLFormElement>(null);
  const [preset, setPreset] = useState<PresetName | undefined>(presetOf(pipeline));
  /** The pipeline as the form has it now. */
  const asFilled = (): PipelineView => {
    const data = new FormData(form.current ?? undefined);
    return {
      ...pipeline,
      stages: pipeline.stages.map((stage) => ({
        ...stage,
        gate: stage.gate === null ? null : (String(data.get(`gate-${stage.name}`)) as GateMode),
      })),
      autoApprove: String(data.get("autoApprove")),
      autoMerge: data.get("autoMerge") === "on",
    };
  };
  /** Sets the fields a preset sets; the others stay as they are. */
  const choose = (name: PresetName) => {
    const fields = form.current?.elements;
    if (fields === undefined) return;
    for (const stage of pipeline.stages) {
      const select = fields.namedItem(`gate-${stage.name}`) as HTMLSelectElement | null;
      if (select !== null && stage.gate !== null && select.value !== "manual")
        select.value = "review";
    }
    (fields.namedItem("autoApprove") as HTMLSelectElement).value = name;
    (fields.namedItem("autoMerge") as HTMLInputElement).checked = PRESETS[name].autoMerge;
    setPreset(name);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (name: string) => String(data.get(name) ?? "").trim();
    const stages: NonNullable<FactoryChange["stages"]> = {};
    for (const stage of pipeline.stages) {
      const change: NonNullable<FactoryChange["stages"]>[string] = {};
      if (stage.gate !== null && value(`gate-${stage.name}`) !== stage.gate) {
        change.gate = value(`gate-${stage.name}`) as GateMode;
      }
      if (stage.kind === "agent" && value(`model-${stage.name}`) !== (stage.model ?? "")) {
        change.model = value(`model-${stage.name}`) || null;
      }
      const environments = Object.fromEntries(
        stage.environments
          .filter(({ name, gate }) => value(`gate-${stage.name}-${name}`) !== gate)
          .map(({ name }) => [name, value(`gate-${stage.name}-${name}`) as GateMode]),
      );
      if (Object.keys(environments).length > 0) change.environments = environments;
      if (Object.keys(change).length > 0) stages[stage.name] = change;
    }
    const risk: NonNullable<FactoryChange["risk"]> = {};
    const autoApprove = value("autoApprove") as "none" | "low" | "medium";
    if (autoApprove !== (pipeline.autoApprove ?? "none")) risk.autoApprove = autoApprove;
    const autoMerge = data.get("autoMerge") === "on";
    if (autoMerge !== pipeline.autoMerge) risk.autoMerge = autoMerge;
    const pullRequest: NonNullable<FactoryChange["pullRequest"]> = {};
    const failedChecks = data.get("failedChecks") === "on";
    if (failedChecks !== pipeline.pullRequest.failedChecks) pullRequest.failedChecks = failedChecks;
    const comments = data.get("comments") === "on";
    if (comments !== pipeline.pullRequest.comments) pullRequest.comments = comments;
    propose.mutate({
      ...(Object.keys(stages).length > 0 && { stages }),
      ...(Object.keys(risk).length > 0 && { risk }),
      ...(Object.keys(pullRequest).length > 0 && { pullRequest }),
    });
  };
  const gateSelect = (name: string, label: string, current: GateMode, manual: boolean) => (
    <div className="grid items-center gap-2 sm:grid-cols-[12rem_1fr]">
      <label htmlFor={id("gate", name)}>{label}</label>
      <select
        id={id("gate", name)}
        name={`gate-${name}`}
        defaultValue={current}
        className="rounded-md border bg-card px-2 py-1"
      >
        <option value="auto">{GATES.auto}</option>
        <option value="review">{GATES.review}</option>
        {manual && <option value="manual">{GATES.manual}</option>}
      </select>
    </div>
  );

  return (
    <form
      ref={form}
      onSubmit={submit}
      onChange={() => setPreset(presetOf(asFilled()))}
      className="mt-3 space-y-3"
    >
      <p className="text-muted-foreground">
        nightmill proposes the change to <code>{project.factory}</code> as a pull request; the
        repository's people review it, and it counts once merged.
      </p>
      <fieldset className="space-y-2 rounded-lg border bg-card p-3">
        <legend className="px-1 font-medium">Way of working</legend>
        <p className="text-muted-foreground">
          Sets the gates, what nightmill approves and whether it merges. Manual stages and the gates
          of deploys stay as they are. High risk always waits for a person.
        </p>
        {(Object.keys(PRESETS) as PresetName[]).map((name) => (
          <label key={name} className="flex items-start gap-2">
            <input
              type="radio"
              name="preset"
              value={name}
              checked={preset === name}
              onChange={() => choose(name)}
              className="mt-1"
            />
            <span>
              <span className="font-medium">{PRESETS[name].name}</span>
              <span className="block text-muted-foreground">{PRESETS[name].text}</span>
            </span>
          </label>
        ))}
        {preset === undefined && (
          <p className="text-muted-foreground">
            Now: its own settings, below. Choose a way above to set them all at once.
          </p>
        )}
      </fieldset>
      <ol className="space-y-2">
        {pipeline.stages.map((stage, index) => (
          <li key={stage.name}>
            <fieldset className="space-y-2 rounded-lg border bg-card p-3">
              <legend className="flex items-center gap-2 px-1 font-medium">
                <span
                  aria-hidden="true"
                  className="flex size-5 items-center justify-center rounded-full bg-muted text-muted-foreground text-xs"
                >
                  {index + 1}
                </span>
                {stage.name}
              </legend>
              {stage.gate !== null &&
                gateSelect(stage.name, "Gate", stage.gate as GateMode, stage.kind === "manual")}
              {stage.environments.map((environment) => (
                <div key={environment.name}>
                  {gateSelect(
                    `${stage.name}-${environment.name}`,
                    `Gate of ${environment.name}`,
                    environment.gate as GateMode,
                    true,
                  )}
                </div>
              ))}
              {stage.kind === "agent" && (
                <div className="grid items-center gap-2 sm:grid-cols-[12rem_1fr]">
                  <label htmlFor={id("model", stage.name)}>Model</label>
                  <ModelSelect
                    id={id("model", stage.name)}
                    name={`model-${stage.name}`}
                    defaultValue={stage.model ?? ""}
                    empty="the project's default"
                    project={project.slug}
                  />
                </div>
              )}
            </fieldset>
          </li>
        ))}
      </ol>
      <fieldset className="space-y-2 rounded-lg border bg-card p-3">
        <legend className="px-1 font-medium">Without a person</legend>
        <div className="grid items-center gap-2 sm:grid-cols-[12rem_1fr]">
          <label htmlFor={id("autoApprove")}>nightmill approves</label>
          <select
            id={id("autoApprove")}
            name="autoApprove"
            defaultValue={pipeline.autoApprove ?? "none"}
            className="rounded-md border bg-card px-2 py-1"
          >
            <option value="none">nothing by itself</option>
            <option value="low">changes of low risk</option>
            <option value="medium">changes of low and medium risk</option>
          </select>
        </div>
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" name="autoMerge" defaultChecked={pipeline.autoMerge} />
          Merges by itself what passed its last gate
        </label>
      </fieldset>
      <fieldset className="space-y-2 rounded-lg border bg-card p-3">
        <legend className="px-1 font-medium">On the pull request</legend>
        <p className="text-muted-foreground">
          Reviews that request changes always send the work back. While the pull request waits, this
          can too:
        </p>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            name="failedChecks"
            defaultChecked={pipeline.pullRequest.failedChecks}
            className="mt-1"
          />
          <span>
            Failed checks
            <span className="block text-muted-foreground">
              The agent gets which checks failed, once for each commit it pushed.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            name="comments"
            defaultChecked={pipeline.pullRequest.comments}
            className="mt-1"
          />
          <span>
            Comments that start with <code>/nightmill</code>
            <span className="block text-muted-foreground">
              From someone who may approve, such as “/nightmill Return 204 here.” The agent gets the
              rest of the comment.
            </span>
          </span>
        </label>
      </fieldset>
      {propose.isError && (
        <p role="alert" className="text-destructive">
          {propose.error.message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={propose.isPending}>
          {propose.isPending ? "Proposing…" : "Propose as a pull request"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone(undefined)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

type StageView = PipelineView["stages"][number];

const DOER: Record<StageView["kind"], { icon: LucideIcon; text: (stage: StageView) => string }> = {
  agent: {
    icon: Bot,
    text: ({ agent }) => `The agent ${agent ?? "of the stage"}`,
  },
  tests: { icon: FlaskConical, text: () => "The test suites" },
  deploy: { icon: Rocket, text: () => "Deploys to each environment in turn" },
  manual: { icon: Hand, text: () => "A person, by hand" },
  merge: { icon: GitMerge, text: () => "Merges the pull request" },
  notify: { icon: Megaphone, text: () => "Tells its channels, and goes on" },
  risk: { icon: Gauge, text: () => "Rates the risk of the change" },
  approval: { icon: UserCheck, text: () => "People approve the work so far" },
  review: {
    icon: ScanSearch,
    text: ({ agent }) => `The agent ${agent ?? "of the work"} reviews it, and changes nothing`,
  },
  check: { icon: ShieldCheck, text: () => "An image checks the change, and changes nothing" },
  external: { icon: Webhook, text: () => "Another system approves, and answers nightmill" },
};

/** What happens when the stage is done, in plain words. */
const THEN: Record<GateMode, string> = {
  auto: "Goes on by itself",
  review: "Waits until a person approves",
  manual: "A person does it and approves",
};

/** Who may approve: the named approvers, or the roles that decide its kind of gate. */
function approvedBy(stage: StageView): string {
  if (stage.approvers.length > 0) return `Approved by ${stage.approvers.join(", ")}`;
  const kind = GATE_KINDS.find(({ kind }) => kind === stage.gateKind);
  return `Approved by the roles that decide ${kind?.label.toLowerCase() ?? stage.gateKind}`;
}

function StageCard({ stage, number }: { stage: StageView; number: number }) {
  const doer = DOER[stage.kind];
  const needsPerson =
    stage.gate === "review" ||
    stage.gate === "manual" ||
    stage.environments.some(({ gate }) => gate !== "auto");
  return (
    <div className="rounded-lg border bg-card p-3 sm:w-48 sm:self-stretch">
      <p className="flex items-center gap-2 font-medium">
        <StepNumber number={number} />
        <span className="min-w-0 break-words">{stage.name}</span>
      </p>
      <p className="mt-1 flex items-start gap-2">
        <doer.icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          {doer.text(stage)}
          {stage.model && (
            <span className="block break-all text-muted-foreground text-xs">{stage.model}</span>
          )}
          {stage.from && (
            <span className="block break-all text-muted-foreground text-xs">
              from the library: {stage.from}
            </span>
          )}
        </span>
      </p>
      {stage.kind === "deploy" ? (
        <ul className="mt-1 space-y-0.5 pl-6">
          {stage.environments.map(({ name, gate }) => (
            <li key={name}>
              {name}: {THEN[gate].toLowerCase()}
            </li>
          ))}
        </ul>
      ) : (
        stage.gate && <p className="mt-1 pl-6">{THEN[stage.gate]}</p>
      )}
      {needsPerson && (
        <p className="mt-1 pl-6 text-muted-foreground text-xs">{approvedBy(stage)}</p>
      )}
    </div>
  );
}

/** The way of working, by its preset's name. */
function wayOf(pipeline: PipelineView): string {
  const preset = presetOf(pipeline);
  return preset === undefined ? "Its own way of working" : PRESETS[preset].name;
}

/** What sends the work back while the pull request waits, besides reviews. */
function followOf(pipeline: PipelineView): string | undefined {
  const { failedChecks, comments } = pipeline.pullRequest;
  if (!failedChecks && !comments) return undefined;
  const what = [
    failedChecks && "failed checks",
    comments && "comments that start with /nightmill",
  ].filter(Boolean);
  return `While its pull request waits, ${what.join(" and ")} send the work back to the agent.`;
}

/** The whole way in a sentence or two: how many steps, where people decide, how much goes in alone. */
function summaryOf(pipeline: PipelineView): string {
  const stages = pipeline.stages.length;
  const people = pipeline.stages.filter(
    ({ gate, environments }) =>
      gate === "review" || gate === "manual" || environments.some((env) => env.gate !== "auto"),
  ).length;
  const way = `A ticket goes through ${stages} ${stages === 1 ? "stage" : "stages"}, then its pull request is merged.`;
  const decide =
    people === 0
      ? "No person has to approve on the way."
      : people === stages
        ? "A person approves at each of them."
        : `A person approves at ${people} of them.`;
  const alone =
    pipeline.autoApprove === null || pipeline.autoApprove === "none"
      ? ""
      : ` nightmill approves changes up to ${pipeline.autoApprove} risk by itself.`;
  return `${way} ${decide}${alone}`;
}

/** The rules of a role as the form shows them, and back. */
const rulesText = (rules: readonly string[] | undefined) => (rules ?? []).join(", ");
const rulesOf = (text: string) =>
  text
    .split(",")
    .map((rule) => rule.trim())
    .filter(Boolean);

function ProjectForm({
  project,
  roles,
  onDone,
}: {
  project: ProjectSettingsView;
  roles: readonly RoleView[] | undefined;
  onDone: (saved: boolean) => void;
}) {
  const docs = useDocs();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: async (change: ProjectChange) => {
      // The token first: the change restarts nightmill, which then reads both.
      if (change.tracker !== undefined && isOwnTracker(change.tracker)) {
        await storeTrackerToken(change.tracker, trackerValues[change.tracker]?.token ?? "");
      }
      return changeProject(project.slug, change);
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["secrets"] });
      onDone(true);
      return client.invalidateQueries({ queryKey: projectSettingsQuery.queryKey });
    },
  });
  // Roles that give something here: the company's and the built-in ones but admin, which stays nightmill's.
  const offered = (roles ?? []).filter(({ name }) => name !== "admin" || name in project.roles);
  const names = [...new Set([...offered.map(({ name }) => name), ...Object.keys(project.roles)])];
  const current = project.tracker.plugin;
  // Another tracker with settings the form does not know, such as a plugin's: changed under Settings.
  const own =
    !isOwnTracker(current) &&
    (project.tracker.settings || !["git", project.tracker.issues].includes(current));
  const [tracker, setTracker] = useState<"git" | "issues" | "jira" | "linear">(
    isOwnTracker(current) ? current : current === "git" ? "git" : "issues",
  );
  const [trackerValues, setTrackerValues] = useState<Record<string, TrackerValues>>(() =>
    isOwnTracker(current) ? { [current]: { settings: project.tracker.with ?? {}, token: "" } } : {},
  );
  const [others, setOthers] = useState(() =>
    project.repositories.map(({ name, repository, scm, write, hidden }) => ({
      name,
      repository,
      scm,
      write,
      hidden,
    })),
  );
  const choices = useQuery(repositoriesQuery).data?.repositories ?? [];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    const usd = (name: string) => (text(name) === "" ? undefined : Number(text(name)));
    const dayUsd = usd("dayUsd");
    const monthUsd = usd("monthUsd");
    save.mutate({
      name: text("name") || null,
      factory: text("factory") || null,
      ...(own
        ? {}
        : {
            tracker,
            ...(isOwnTracker(tracker) && {
              trackerWith: trackerSettings(tracker, trackerValues[tracker]?.settings ?? {}),
            }),
          }),
      budget:
        dayUsd === undefined && monthUsd === undefined
          ? null
          : {
              ...(dayUsd !== undefined && { dayUsd }),
              ...(monthUsd !== undefined && { monthUsd }),
            },
      roles: Object.fromEntries(names.map((name) => [name, rulesOf(text(`role-${name}`))])),
      repositories: Object.fromEntries(
        others
          .filter(({ name, repository }) => name.trim() !== "" || repository.trim() !== "")
          .map(({ name, repository, scm, write, hidden }) => {
            const path = repository
              .trim()
              .replace(/^https?:\/\//, "")
              .replace(/\.git$/, "");
            // Picked from the list, it is on that list's code host.
            const host = choices.find((choice) => choice.repository === path)?.scm ?? scm;
            return [
              name.trim(),
              {
                repository: path,
                ...(host ? { scm: host } : {}),
                ...(write && { write }),
                ...(hidden && { hidden }),
              },
            ];
          }),
      ),
    });
  };
  const setOther = (index: number, field: "name" | "repository", value: string) =>
    setOthers((all) =>
      all.map((other, at) =>
        at !== index
          ? other
          : field === "name"
            ? { ...other, name: value }
            : { ...other, repository: value, scm: null },
      ),
    );

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1">
        <label htmlFor={`${project.slug}-name`} className="block">
          Name (optional)
        </label>
        <Input
          id={`${project.slug}-name`}
          name="name"
          defaultValue={project.name ?? ""}
          placeholder={project.slug}
          maxLength={100}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${project.slug}-factory`} className="block">
          Pipeline file in the repository
        </label>
        <Input
          id={`${project.slug}-factory`}
          name="factory"
          defaultValue={project.factory === "factory.yaml" ? "" : project.factory}
          placeholder="factory.yaml"
          maxLength={200}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${project.slug}-tracker`} className="block">
          Tickets
        </label>
        {own ? (
          <span className="block py-2 text-muted-foreground">
            {TRACKERS[project.tracker.plugin] ?? project.tracker.plugin}, with settings of its own:
            change it under Settings.
          </span>
        ) : (
          <select
            id={`${project.slug}-tracker`}
            name="tracker"
            value={tracker}
            onChange={(event) => setTracker(event.target.value as typeof tracker)}
            className="w-full rounded-md border bg-card px-2 py-2"
          >
            <option value="git">{TRACKERS.git}</option>
            {project.tracker.issues && (
              <option value="issues">{TRACKERS[project.tracker.issues]}</option>
            )}
            <option value="jira">{OWN_TRACKERS.jira.title}</option>
            <option value="linear">{OWN_TRACKERS.linear.title}</option>
          </select>
        )}
      </div>
      {!own && isOwnTracker(tracker) && (
        <div className="sm:col-span-2">
          <TrackerFields
            plugin={tracker}
            id={`${project.slug}-tracker`}
            values={trackerValues[tracker] ?? { settings: {}, token: "" }}
            onChange={(values) => setTrackerValues((all) => ({ ...all, [tracker]: values }))}
          />
        </div>
      )}
      <div className="space-y-1">
        <label htmlFor={`${project.slug}-day`} className="block">
          Most per day, in US dollars (optional)
        </label>
        <Input
          id={`${project.slug}-day`}
          name="dayUsd"
          type="number"
          min="0.01"
          step="0.01"
          defaultValue={project.budget?.dayUsd ?? ""}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${project.slug}-month`} className="block">
          Most per month, in US dollars (optional)
        </label>
        <Input
          id={`${project.slug}-month`}
          name="monthUsd"
          type="number"
          min="0.01"
          step="0.01"
          defaultValue={project.budget?.monthUsd ?? ""}
        />
      </div>
      <fieldset className="space-y-2 sm:col-span-2">
        <legend className="mb-1">Members: roles in this project, besides everyone's own</legend>
        <p className="text-muted-foreground text-xs">
          Only those named here, and administrators, see the project and its tickets and costs. A
          role that gives nothing more, such as <code>stakeholder</code>, only lets them see it.{" "}
          Separated by commas: <code>group:</code> with a group of your identity provider,{" "}
          <code>user:</code> with an e-mail address, or <code>everyone</code>.{" "}
          <ExternalLink href={docs("login.md#roles-in-a-project")}>More about it</ExternalLink>
        </p>
        {names.map((name) => (
          <div key={name} className="grid items-center gap-2 sm:grid-cols-[12rem_1fr]">
            <label htmlFor={`${project.slug}-role-${name}`}>{titleOf(roles, name)}</label>
            <Input
              id={`${project.slug}-role-${name}`}
              name={`role-${name}`}
              defaultValue={rulesText(project.roles[name])}
              placeholder="group:shop-team"
              autoComplete="off"
            />
          </div>
        ))}
      </fieldset>
      <fieldset className="space-y-2 sm:col-span-2">
        <legend className="mb-1">Other repositories its agents read</legend>
        <p className="text-muted-foreground text-xs">
          Up to ten, such as another team's API or a shared library, each with a short name. Its
          agents read their default branch. Where they may change one, a ticket gets a pull request
          there too, which nightmill merges together with the one in {project.repository}. nightmill
          needs read access to them, and write access to those it may change, as to this one.{" "}
          <ExternalLink href={docs("deployment.md#several-repositories")}>
            More about it
          </ExternalLink>
        </p>
        <datalist id={`${project.slug}-choices`}>
          {choices
            .filter((choice) => choice.repository !== project.repository)
            .map((choice) => (
              <option key={`${choice.scm} ${choice.repository}`} value={choice.repository} />
            ))}
        </datalist>
        {others.map((other, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
          <div key={index} className="grid items-center gap-2 sm:grid-cols-[10rem_1fr_auto_auto]">
            <Input
              aria-label={`Name of repository ${index + 1}`}
              value={other.name}
              onChange={(event) => setOther(index, "name", event.target.value)}
              placeholder="api"
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              title="lowercase letters, digits and dashes"
              required
              autoComplete="off"
            />
            <Input
              aria-label={`Repository ${index + 1}`}
              value={other.repository}
              onChange={(event) => setOther(index, "repository", event.target.value)}
              placeholder="github.com/acme/orders-api"
              list={`${project.slug}-choices`}
              required
              autoComplete="off"
            />
            <label className="flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={other.write}
                onChange={(event) =>
                  setOthers((all) =>
                    all.map((each, at) =>
                      at === index ? { ...each, write: event.target.checked, hidden: false } : each,
                    ),
                  )
                }
              />
              may change it
            </label>
            <label
              className="flex items-center gap-1 text-xs"
              title="No agent gets it: only test suites and deploy steps, such as protected acceptance tests"
            >
              <input
                type="checkbox"
                checked={other.hidden}
                onChange={(event) =>
                  setOthers((all) =>
                    all.map((each, at) =>
                      at === index ? { ...each, hidden: event.target.checked, write: false } : each,
                    ),
                  )
                }
              />
              hidden from agents
            </label>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOthers((all) => all.filter((_, at) => at !== index))}
            >
              Remove
            </Button>
          </div>
        ))}
        {others.length < 10 && (
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              setOthers((all) => [
                ...all,
                { name: "", repository: "", scm: null, write: false, hidden: false },
              ])
            }
          >
            Add a repository
          </Button>
        )}
      </fieldset>
      {save.isError && (
        <p role="alert" className="text-destructive sm:col-span-2">
          {save.error.message}
        </p>
      )}
      <div className="flex gap-2 sm:col-span-2">
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
