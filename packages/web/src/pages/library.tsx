import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, type FormEvent, useContext, useState } from "react";
import { Message } from "../components/message.js";
import { ModelRulesForm } from "../components/model-rules.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import {
  type LibraryKind,
  type LibraryView,
  libraryQuery,
  removeLibraryEntry,
  removeLibraryGroup,
  sessionQuery,
  setLibraryEntry,
  setLibraryGroup,
  setLibraryMcp,
  setLibraryMinimum,
  setLibraryModels,
  setProjectModels,
} from "../lib/api.js";

interface Entry {
  name: string;
  text: string;
  required: boolean;
  description?: string;
}

/** How each part of the library is named and explained. */
const KINDS: Record<
  LibraryKind,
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

/** The project group whose part of the library is shown, or undefined for what all projects get. */
const Scope = createContext<string | undefined>(undefined);

/** What the organization gives all of its projects, and those of each project group. */
export function LibraryPage() {
  const { data: session } = useQuery(sessionQuery);
  const library = useQuery(libraryQuery);
  const [scope, setScope] = useState<string | "new">();
  const admin = session?.role === "admin";
  const changeable = admin && library.data?.changeable === true;
  const group =
    scope === undefined || scope === "new"
      ? undefined
      : library.data?.groups.find(({ name }) => name === scope);
  const content = group ?? library.data;

  return (
    <>
      <title>Library · nightmill</title>
      <h1 className="font-semibold text-xl">Library</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        What your organization gives the agents of its projects: all of them, and those of each
        project group, such as the ones that handle payments. A <strong>required</strong> entry goes
        to every project it is for; a project takes the others by name, or all of them with{" "}
        <code>extends: org://defaults</code> in its <code>factory.yaml</code>. Every change is a new
        version of the settings, and nightmill restarts to apply it.
      </p>
      {library.isError && <Message error>Cannot load the library: {library.error.message}</Message>}
      {library.data && !library.data.changeable && admin && (
        <Message>nightmill.yaml sets the library, or locks the settings: change it there.</Message>
      )}
      {library.data && (
        <nav aria-label="Parts of the library" className="mb-6 flex flex-wrap gap-2">
          <ScopeButton current={scope} value={undefined} onSelect={setScope}>
            All projects
          </ScopeButton>
          {library.data.groups.map(({ name }) => (
            <ScopeButton key={name} current={scope} value={name} onSelect={setScope}>
              {name}
            </ScopeButton>
          ))}
          {changeable && (
            <ScopeButton current={scope} value="new" onSelect={setScope}>
              New project group…
            </ScopeButton>
          )}
        </nav>
      )}
      {library.data && scope === "new" && (
        <GroupForm
          projects={library.data.projects}
          taken={library.data.groups.map(({ name }) => name)}
          onDone={(name) => setScope(name)}
        />
      )}
      {library.data && content && scope !== "new" && (
        <Scope.Provider value={group?.name} key={group?.name ?? ""}>
          {group && (
            <GroupHeader
              group={group}
              projects={library.data.projects}
              changeable={changeable}
              onRemoved={() => setScope(undefined)}
            />
          )}
          <ModelsSection
            models={content.models}
            inherited={group ? library.data.models : undefined}
            changeable={changeable}
          />
          {!group && (
            <ProjectModelsSection
              projects={library.data.projects}
              own={library.data.projectModels}
              inherited={library.data.models}
              changeable={changeable}
            />
          )}
          <Section kind="principles" entries={content.principles} changeable={changeable} />
          <Section kind="skills" entries={content.skills} changeable={changeable} />
          <McpSection servers={content.mcp} changeable={changeable} />
          <MinimumSection
            minimum={content.minimum}
            limited={group ? [] : library.data.limited}
            builtinStages={library.data.builtinStages}
            changeable={changeable}
          />
        </Scope.Provider>
      )}
    </>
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

type Group = LibraryView["groups"][number];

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
    mutationFn: () => removeLibraryGroup(group.name),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["library"] });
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
    mutationFn: (input: { name: string; description: string; projects: string[] }) =>
      setLibraryGroup(input.name, {
        projects: input.projects,
        ...(input.description ? { description: input.description } : {}),
      }),
    onSuccess: async (_, input) => {
      await client.invalidateQueries({ queryKey: ["library"] });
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
  kind: LibraryKind;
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
  changeable,
}: {
  minimum: LibraryView["minimum"];
  limited: LibraryView["limited"];
  builtinStages: LibraryView["builtinStages"];
  changeable: boolean;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: LibraryView["minimum"]) => setLibraryMinimum(value, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save.mutate({
      gate: data.get("review") === "on" ? "review" : "auto",
      autoApprove: String(data.get("autoApprove")) as LibraryView["minimum"]["autoApprove"],
      autoMerge: data.get("autoMerge") === "on",
      stages: builtinStages
        .map(({ name }) => name)
        .filter((name) => data.get(`stage-${name}`) === "on"),
    });
  };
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
            <fieldset className="space-y-2">
              <legend className="text-sm">Built-in stages every pipeline has</legend>
              <p className="text-muted-foreground text-sm">
                An agent checks the work for one concern and sends back what has to be fixed. Each
                goes after the last stage that changes code, unless the pipeline has it there
                already.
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
          </fieldset>
          {save.isError && (
            <p role="alert" className="text-destructive text-sm">
              {save.error.message}
            </p>
          )}
          {changeable && (
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save the minimum"}
            </Button>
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

/** The model aliases and allowed models of all projects, or of a project group. */
function ModelsSection({
  models,
  inherited,
  changeable,
}: {
  models: LibraryView["models"];
  /** What all projects get, for a group. */
  inherited: LibraryView["models"] | undefined;
  changeable: boolean;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: LibraryView["models"]) => setLibraryModels(value, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  return (
    <section className="mb-8" aria-labelledby="models-title">
      <h2 id="models-title" className="font-semibold text-lg">
        Models
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        {group
          ? `The models of the projects in ${group}: its aliases come before those of all projects, and its allowed models replace theirs. A project in several groups may use only what each allows.`
          : "The models every project uses, unless its factory.yaml names others, and the models it may use at all. Change them here, and all projects follow."}{" "}
        A model of a provider other than Anthropic runs with OpenCode, by itself.
      </p>
      <Card className="p-4">
        <ModelRulesForm
          id={group ? `models-${group}` : "models"}
          key={JSON.stringify(models)}
          value={models}
          {...(inherited && { inherited })}
          changeable={changeable}
          onSave={(value) => save.mutate(value)}
          saving={save.isPending}
          error={save.error?.message}
        />
      </Card>
    </section>
  );
}

/** Models for one project, which come before the library's. */
function ProjectModelsSection({
  projects,
  own,
  inherited,
  changeable,
}: {
  projects: string[];
  own: LibraryView["projectModels"];
  inherited: LibraryView["models"];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const [project, setProject] = useState<string>("");
  const save = useMutation({
    mutationFn: (value: LibraryView["models"]) => setProjectModels(project, value),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  if (projects.length === 0) return null;
  const adjusted = Object.keys(own).sort();
  return (
    <section className="mb-8" aria-labelledby="project-models-title">
      <h2 id="project-models-title" className="font-semibold text-lg">
        Models of one project
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        For a project that needs others: its aliases come first, and its allowed models replace all
        others. Leave everything empty to let it follow the library again.
        {adjusted.length > 0 && ` Own models now: ${adjusted.join(", ")}.`}
      </p>
      <Card className="space-y-4 p-4">
        <div className="space-y-1">
          <label htmlFor="project-models-project" className="block text-sm">
            Project
          </label>
          <select
            id="project-models-project"
            value={project}
            onChange={(event) => setProject(event.target.value)}
            className="h-9 rounded-md border bg-background px-2 text-sm"
          >
            <option value="">Choose a project</option>
            {projects.map((slug) => (
              <option key={slug} value={slug}>
                {slug}
                {own[slug] ? " (own models)" : ""}
              </option>
            ))}
          </select>
        </div>
        {project !== "" && (
          <ModelRulesForm
            id={`project-${project}`}
            key={`${project} ${JSON.stringify(own[project])}`}
            value={own[project] ?? { aliases: {}, allowed: [] }}
            inherited={inherited}
            changeable={changeable}
            submitLabel={`Save the models of ${project}`}
            onSave={(value) => save.mutate(value)}
            saving={save.isPending}
            error={save.error?.message}
          />
        )}
      </Card>
    </section>
  );
}

/** MCP servers every project may name, besides its own. */
function McpSection({ servers, changeable }: { servers: string[]; changeable: boolean }) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (servers: string[]) => setLibraryMcp(servers, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["library"] });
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

function EntryCard({
  kind,
  entry,
  changeable,
  onEdit,
}: {
  kind: LibraryKind;
  entry: Entry;
  changeable: boolean;
  onEdit: () => void;
}) {
  const group = useContext(Scope);
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeLibraryEntry(kind, entry.name, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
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
  kind: LibraryKind;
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
      return setLibraryEntry(kind, entryName, body, group);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["library"] });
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
