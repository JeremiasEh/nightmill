import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Message } from "../components/message.js";
import { ModelRulesForm } from "../components/model-rules.js";
import { Card } from "../components/ui/card.js";
import {
  type LibraryView,
  libraryQuery,
  sessionQuery,
  setLibraryModels,
  setProjectModels,
} from "../lib/api.js";

/**
 * The models of the organization: which of each provider's models projects
 * may use, which they use by default, and those of a project that needs
 * others. Wherever a model is chosen, only these are offered.
 */
export function ModelsPage() {
  const { data: session } = useQuery(sessionQuery);
  const library = useQuery(libraryQuery);
  const changeable = session?.role === "admin" && library.data?.changeable === true;
  return (
    <>
      <h1 className="mb-1 font-semibold text-xl">Models</h1>
      <p className="mb-4 max-w-2xl text-muted-foreground text-sm">
        Which models your projects may use, of the providers set up under{" "}
        <Link to="/setup" hash="model-access" className="underline">
          Setup → Model access
        </Link>
        , and which they use by default. Wherever a model is chosen, such as for a stage of a
        project, only these are offered. A model of a provider other than Anthropic runs with
        OpenCode, see{" "}
        <Link to="/agents" className="underline">
          Agents
        </Link>
        . A project group can narrow them in the{" "}
        <Link to="/library" className="underline">
          Library
        </Link>
        .
      </p>
      {library.isError && <Message error>{library.error.message}</Message>}
      {library.data && (
        <>
          {!library.data.changeable && (
            <Message>
              nightmill.yaml sets the models here; change them there, or move the settings into
              nightmill under Settings.
            </Message>
          )}
          <ModelsSection models={library.data.models} changeable={changeable} />
          <ProjectModelsSection
            projects={library.data.projects}
            own={library.data.projectModels}
            inherited={library.data.models}
            changeable={changeable}
          />
        </>
      )}
    </>
  );
}

/** The models of all projects, or of a project group, which narrows them. */
export function ModelsSection({
  group,
  models,
  inherited,
  changeable,
}: {
  group?: string;
  models: LibraryView["models"];
  /** What all projects get, for a group. */
  inherited?: LibraryView["models"];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: LibraryView["models"]) => setLibraryModels(value, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  return (
    <section className="mb-8" aria-labelledby="models-title">
      <h2 id="models-title" className="font-semibold text-lg">
        {group ? `Models of ${group}` : "Models of all projects"}
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        {group
          ? `For the projects in ${group}: its default models come before those of all projects, and its allowed models replace theirs. A project in several groups may use only what each allows.`
          : "Every project uses these unless it names others, and may use only the models allowed. Change them here, and all projects follow."}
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
        {save.isSuccess && (
          <p role="status" className="mt-2 text-sm">
            Saved. nightmill restarts to apply it.
          </p>
        )}
      </Card>
    </section>
  );
}

/** Models for one project, which come before those of all projects. */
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
        For a project that needs others: its default models come first, and its allowed models
        replace all others, within those of all projects. Leave everything empty to let it follow
        all projects again.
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
