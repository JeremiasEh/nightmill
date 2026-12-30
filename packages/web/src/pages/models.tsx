import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Message } from "../components/message.js";
import { ModelRulesForm } from "../components/model-rules.js";
import { PageHeader } from "../components/page-header.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import {
  type PoliciesView,
  policiesQuery,
  sessionQuery,
  setPoliciesModels,
  setProjectModels,
} from "../lib/api.js";

/**
 * The models of the organization: which of each provider's models projects
 * may use, which they use by default, and those of a project that needs
 * others. Wherever a model is chosen, only these are offered.
 */
export function ModelsPage() {
  const { data: session } = useQuery(sessionQuery);
  const policies = useQuery(policiesQuery);
  const changeable = session?.role === "admin" && policies.data?.changeable === true;
  return (
    <>
      <PageHeader
        title="Models"
        description="Which models your projects may use, and which they use by default."
        docs="web.md#models"
      />
      <p className="-mt-2 mb-6 max-w-3xl text-muted-foreground text-sm">
        The models come from the providers set up under{" "}
        <Link to="/setup" hash="model-access" className="underline">
          Settings → Setup checklist → Model access
        </Link>
        . Wherever a model is chosen, such as for a stage of a project, only these are offered. A
        model of a provider other than Anthropic runs with OpenCode, see{" "}
        <Link to="/agents" className="underline">
          Agents
        </Link>
        . A project group can narrow them under{" "}
        <Link to="/policies" className="underline">
          Policies
        </Link>
        .
      </p>
      {policies.isError && <Message error>{policies.error.message}</Message>}
      {policies.data && (
        <>
          {!policies.data.changeable && (
            <Message>
              nightmill.yaml sets the models here; change them there, or move the settings into
              nightmill under Settings.
            </Message>
          )}
          <ModelsSection models={policies.data.models} changeable={changeable} />
          <ProjectModelsSection
            projects={policies.data.projects}
            own={policies.data.projectModels}
            inherited={policies.data.models}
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
  models: PoliciesView["models"];
  /** What all projects get, for a group. */
  inherited?: PoliciesView["models"];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: PoliciesView["models"]) => setPoliciesModels(value, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["policies"] }),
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
      <FallbacksForm
        id={group ? `fallbacks-${group}` : "fallbacks"}
        models={models}
        changeable={changeable}
        onSave={(fallbacks) => save.mutate({ ...models, fallbacks })}
        saving={save.isPending}
      />
    </section>
  );
}

/** `model: fallback, fallback`, a line each, as the form shows them. */
const fallbackLines = (fallbacks: Record<string, string[]>) =>
  Object.entries(fallbacks)
    .map(([model, then]) => `${model}: ${then.join(", ")}`)
    .join("\n");

function parseFallbacks(text: string): Record<string, string[]> | string {
  const fallbacks: Record<string, string[]> = {};
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const [model, rest] = line.split(/:(.*)/s).map((part) => part?.trim() ?? "");
    const then = (rest ?? "")
      .split(",")
      .map((each) => each.trim())
      .filter(Boolean);
    if (!model || then.length === 0) {
      return `line ${index + 1}: write it as \`<provider>/<model>: <provider>/<model>, …\``;
    }
    fallbacks[model] = then;
  }
  return fallbacks;
}

/** The models to go on with when a model's provider fails or turns runs away. */
function FallbacksForm({
  id,
  models,
  changeable,
  onSave,
  saving,
}: {
  id: string;
  models: PoliciesView["models"];
  changeable: boolean;
  onSave: (fallbacks: Record<string, string[]>) => void;
  saving: boolean;
}) {
  const [text, setText] = useState(() => fallbackLines(models.fallbacks ?? {}));
  const [problem, setProblem] = useState<string>();
  return (
    <Card className="mt-3 p-4 text-sm">
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = parseFallbacks(text);
          if (typeof parsed === "string") return setProblem(parsed);
          setProblem(undefined);
          onSave(parsed);
        }}
      >
        <label htmlFor={id} className="block font-medium">
          Fallback models
        </label>
        <p className="text-muted-foreground">
          When a model&apos;s provider fails a run, or turns it away for its rate limits, the
          stage&apos;s next try goes on with the next of these that the project may use. One line a
          model, such as <code>anthropic/claude-opus-5-5: bedrock/claude-opus-5-5</code>.
        </p>
        <textarea
          id={id}
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={!changeable}
          rows={3}
          className="w-full rounded-md border bg-background p-2 font-mono text-xs"
        />
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        {changeable && (
          <Button type="submit" variant="outline" disabled={saving}>
            Save the fallbacks
          </Button>
        )}
      </form>
    </Card>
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
  own: PoliciesView["projectModels"];
  inherited: PoliciesView["models"];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const [project, setProject] = useState<string>("");
  const save = useMutation({
    mutationFn: (value: PoliciesView["models"]) => setProjectModels(project, value),
    onSuccess: () => client.invalidateQueries({ queryKey: ["policies"] }),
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
