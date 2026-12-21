import type { ProjectView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { ExternalLink } from "../components/external-link.js";
import { Message } from "../components/message.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  changeProject,
  type ProjectChange,
  type ProjectSettingsView,
  projectSettingsQuery,
  projectsQuery,
  type RoleView,
  rolesQuery,
  sessionQuery,
} from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { formatCost } from "../lib/format.js";
import { ProjectsInFile } from "./new-project.js";
import { GATE_KINDS, titleOf } from "./roles-editor.js";

const GATES: Record<string, string> = {
  auto: "goes on by itself",
  review: "waits for a review",
  manual: "a person does it",
};

const TRACKERS: Record<string, string> = {
  git: "Markdown files in the repository",
  github: "GitHub issues with the label nightmill",
  gitlab: "GitLab issues with the label nightmill",
  jira: "Jira",
};

/** Where a file of the repository is shown, on GitHub or GitLab. */
function fileUrl(project: ProjectSettingsView, path: string) {
  return project.scm === "gitlab"
    ? `${project.url}/-/blob/HEAD/${path}`
    : `${project.url}/blob/HEAD/${path}`;
}

/** The projects, with what nightmill keeps of each and how each works. */
export function ProjectsPage() {
  const { data: session } = useQuery(sessionQuery);
  const settings = useQuery({ ...projectSettingsQuery, enabled: session?.role === "admin" });
  const projects = useQuery(projectsQuery);
  if (session?.role !== "admin") {
    return <Message>Only an administrator can set up projects.</Message>;
  }
  const activity = new Map(projects.data?.projects.map((project) => [project.slug, project]));
  return (
    <>
      <title>Projects · nightmill</title>
      <h1 className="font-semibold text-xl">Projects</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        The repositories nightmill works on. Name, tickets, budget and roles are kept by nightmill
        and change here; how a project works is in the <code>factory.yaml</code> of its repository.
      </p>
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
          {settings.data.projects.map((project) => (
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
        {changeable && !editing && (
          <Button
            variant="outline"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
          >
            Change
          </Button>
        )}
      </div>
      <p className="mb-3">
        <ExternalLink href={project.url}>{project.repository}</ExternalLink>
      </p>
      {project.problem && (
        <p role="alert" className="mb-3 text-destructive">
          nightmill cannot read it: {project.problem}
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
          <dt className="text-muted-foreground">Roles here</dt>
          <dd>
            {projectRoles.length > 0
              ? projectRoles
                  .map(([name, rules]) => `${titleOf(roles, name)}: ${rules.join(", ")}`)
                  .join("; ")
              : "only everyone's own"}
          </dd>
          <dt className="text-muted-foreground">Code host</dt>
          <dd>{project.scm}</dd>
        </dl>
      )}
      <Pipeline project={project} />
    </Card>
  );
}

function Pipeline({ project }: { project: ProjectSettingsView }) {
  const { pipeline } = project;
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
          <ol className="space-y-1">
            {pipeline.stages.map((stage, index) => (
              <li key={stage.name} className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-muted-foreground">{index + 1}.</span>
                <span className="font-medium">{stage.name}</span>
                <span className="text-muted-foreground">{stageText(stage)}</span>
                <Badge>
                  {GATE_KINDS.find(({ kind }) => kind === stage.gateKind)?.label ?? stage.gateKind}
                </Badge>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-muted-foreground">
            {pipeline.autoApprove === null || pipeline.autoApprove === "none"
              ? "A person approves every change."
              : `nightmill approves changes up to ${pipeline.autoApprove} risk by itself.`}{" "}
            {pipeline.autoMerge ? "It merges by itself." : "A person merges."}
            {pipeline.tasks.length > 0 && ` Tasks: ${pipeline.tasks.join(", ")}.`}
          </p>
          {pipeline.limited.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {pipeline.limited.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function stageText(stage: NonNullable<ProjectSettingsView["pipeline"]>["stages"][number]) {
  const who =
    stage.kind === "agent"
      ? `${stage.agent}${stage.model ? ` with ${stage.model}` : ""}`
      : stage.kind === "tests"
        ? "tests"
        : stage.kind === "manual"
          ? "by hand"
          : "deploys";
  const gate =
    stage.kind === "deploy"
      ? stage.environments.map(({ name, gate }) => `${name}: ${GATES[gate] ?? gate}`).join(", ")
      : stage.gate
        ? `${GATES[stage.gate] ?? stage.gate}${stage.approvers.length > 0 ? `, by ${stage.approvers.join(", ")}` : ""}`
        : "";
  return `${who}; ${gate}`;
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
    mutationFn: (change: ProjectChange) => changeProject(project.slug, change),
    onSuccess: () => {
      onDone(true);
      return client.invalidateQueries({ queryKey: projectSettingsQuery.queryKey });
    },
  });
  // Roles that give something here: the company's and the built-in ones but admin, which stays nightmill's.
  const offered = (roles ?? []).filter(({ name }) => name !== "admin" || name in project.roles);
  const names = [...new Set([...offered.map(({ name }) => name), ...Object.keys(project.roles)])];
  const own =
    project.tracker.settings || !["git", project.tracker.issues].includes(project.tracker.plugin);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    const usd = (name: string) => (text(name) === "" ? undefined : Number(text(name)));
    const dayUsd = usd("dayUsd");
    const monthUsd = usd("monthUsd");
    save.mutate({
      name: text("name") || null,
      ...(own ? {} : { tracker: text("tracker") as "git" | "issues" }),
      budget:
        dayUsd === undefined && monthUsd === undefined
          ? null
          : {
              ...(dayUsd !== undefined && { dayUsd }),
              ...(monthUsd !== undefined && { monthUsd }),
            },
      roles: Object.fromEntries(names.map((name) => [name, rulesOf(text(`role-${name}`))])),
    });
  };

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
            defaultValue={project.tracker.plugin === "git" ? "git" : "issues"}
            className="w-full rounded-md border bg-card px-2 py-2"
          >
            <option value="git">{TRACKERS.git}</option>
            {project.tracker.issues && (
              <option value="issues">{TRACKERS[project.tracker.issues]}</option>
            )}
          </select>
        )}
      </div>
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
        <legend className="mb-1">Roles in this project, besides everyone's own</legend>
        <p className="text-muted-foreground text-xs">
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
