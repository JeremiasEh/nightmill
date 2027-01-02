import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
  checkFlow,
  dropFlowDraft,
  type PoliciesView,
  publishFlow,
  removeFlow,
  setFlowDraft,
} from "../lib/api.js";
import type { FlowDraft } from "../lib/flow-model.js";
import { FlowCompare } from "./flow/compare.js";
import { FlowEditor } from "./flow/editor.js";
import { FlowDrawn, FlowShown } from "./flow/shown.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

type LibraryFlow = PoliciesView["flows"][number];
type BuiltinFlow = PoliciesView["builtinFlows"][number];

/**
 * The organization's flows: a project takes one with `flows: { default:
 * org://<name> }`. Changes are drafts until they are published as the next
 * version.
 */
export function FlowLibrarySection({
  flows,
  builtin,
  group,
  changeable,
  library = [],
  builtinStages = [],
}: {
  flows: LibraryFlow[];
  /** The stages of the scope's library, by name, to add to a flow. */
  library?: string[];
  /** nightmill's stages an agent can take the instructions of. */
  builtinStages?: { name: string; title: string; kind?: "review" | "check" }[];
  /** nightmill's own flows, shown to choose from; none in a group's part. */
  builtin: BuiltinFlow[];
  /** The project group it belongs to; left out: all projects. */
  group: string | undefined;
  changeable: boolean;
}) {
  const [editing, setEditing] = useState<LibraryFlow | "new">();
  return (
    <section className="mb-8" aria-labelledby="flows-title">
      <h2 id="flows-title" className="font-semibold text-lg">
        Flows
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Whole pipelines that projects{group ? ` in ${group}` : ""} take with{" "}
        <code>flows: {"{ default: org://<name> }"}</code> in their <code>factory.yaml</code>, or for
        some tickets with <code>rules</code> on their labels. A change is a draft until you publish
        it: projects that follow a flow take its new version for their next tickets, those that pin
        one with <code>@&lt;version&gt;</code> keep theirs, and tickets under way keep the flow they
        started with.
      </p>
      {editing !== undefined && (
        <FlowForm
          flow={editing === "new" ? undefined : editing}
          taken={flows.map(({ name }) => name)}
          group={group}
          library={library}
          builtinStages={builtinStages}
          onDone={() => setEditing(undefined)}
        />
      )}
      {flows.length === 0 && editing === undefined && (
        <Card className="mb-3 p-4 text-sm">
          No flows yet. Start with the way most of your work should go, and a shorter one for bugs.
        </Card>
      )}
      <div className="space-y-3">
        {flows.map((flow) => (
          <FlowCard
            key={flow.name}
            flow={flow}
            group={group}
            changeable={changeable}
            onEdit={() => setEditing(flow)}
          />
        ))}
      </div>
      {changeable && editing === undefined && (
        <Button className="mt-3" onClick={() => setEditing("new")}>
          Add a flow
        </Button>
      )}
      {builtin.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm">
            nightmill's flows: projects take them as <code>nightmill://&lt;name&gt;</code>
          </summary>
          <p className="mt-2 max-w-2xl text-muted-foreground text-sm">
            <code>$agent</code> is the agent that does the work: the project's{" "}
            <code>flows.agent</code>, or else the first agent under Agents. A new version comes with
            an update of nightmill; a project pins one with <code>@&lt;version&gt;</code>.
          </p>
          <div className="mt-2 space-y-3">
            {builtin.map((flow) => (
              <Card key={flow.name} className="p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium">{flow.title}</h3>
                  <Badge>
                    <code>nightmill://{flow.name}</code>
                  </Badge>
                  <Badge tone="info">version {flow.version}</Badge>
                </div>
                <p className="mt-1 text-muted-foreground text-sm">{flow.description}</p>
                <FlowDrawn picture={flow.picture ?? null} content={flow} />
              </Card>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

function FlowCard({
  flow,
  group,
  changeable,
  onEdit,
}: {
  flow: LibraryFlow;
  group: string | undefined;
  changeable: boolean;
  onEdit: () => void;
}) {
  const client = useQueryClient();
  const done = () => client.invalidateQueries({ queryKey: ["policies"] });
  const publish = useMutation({ mutationFn: () => publishFlow(flow.name, group), onSuccess: done });
  const drop = useMutation({ mutationFn: () => dropFlowDraft(flow.name, group), onSuccess: done });
  const remove = useMutation({ mutationFn: () => removeFlow(flow.name, group), onSuccess: done });
  const latest = flow.versions.at(-1);
  const [shown, setShown] = useState<number | "draft" | undefined>(undefined);
  const [comparing, setComparing] = useState(false);
  const showing =
    shown === "draft" ? flow.draft : (flow.versions.find((each) => each.version === shown) ?? null);
  const reference = `org://${flow.name}`;
  const error = publish.error ?? drop.error ?? remove.error;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{flow.title ?? flow.name}</h3>
        <Badge>
          <code>{reference}</code>
        </Badge>
        {latest ? (
          <Badge tone="info">version {latest.version}</Badge>
        ) : (
          <Badge tone="warning">not published</Badge>
        )}
        {flow.draft && <Badge tone="warning">draft</Badge>}
        {flow.pack && <Badge tone="info">from the pack {flow.pack}</Badge>}
        {changeable && !flow.pack && (
          <span className="ml-auto flex flex-wrap gap-2">
            <Button className="h-8" variant="outline" onClick={onEdit}>
              {flow.draft ? "Change the draft…" : "Change…"}
            </Button>
            {flow.draft && (
              <>
                <Button
                  className="h-8"
                  disabled={publish.isPending}
                  onClick={() => publish.mutate()}
                >
                  Publish version {(latest?.version ?? 0) + 1}
                </Button>
                <Button
                  className="h-8"
                  variant="outline"
                  disabled={drop.isPending}
                  onClick={() => drop.mutate()}
                >
                  Drop the draft
                </Button>
              </>
            )}
            <Button
              className="h-8"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${flow.name} with all its versions? A project whose factory.yaml names ${reference} stops until it no longer does.`,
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
      {flow.description && <p className="mt-1 text-muted-foreground text-sm">{flow.description}</p>}
      <div className="mt-2 flex flex-wrap gap-2 text-sm">
        {flow.versions.map((each) => (
          <Button
            key={each.version}
            className="h-7"
            variant={shown === each.version ? "default" : "outline"}
            aria-pressed={shown === each.version}
            onClick={() => setShown(shown === each.version ? undefined : each.version)}
            title={[each.author, each.at?.slice(0, 10)].filter(Boolean).join(", ")}
          >
            {`@${each.version}`}
          </Button>
        ))}
        {flow.draft && (
          <Button
            className="h-7"
            variant={shown === "draft" ? "default" : "outline"}
            aria-pressed={shown === "draft"}
            onClick={() => setShown(shown === "draft" ? undefined : "draft")}
          >
            Draft
          </Button>
        )}
        {flow.versions.length + (flow.draft ? 1 : 0) >= 2 && (
          <Button
            className="h-7"
            variant={comparing ? "default" : "outline"}
            aria-pressed={comparing}
            onClick={() => setComparing(!comparing)}
          >
            Compare
          </Button>
        )}
      </div>
      {comparing && <FlowCompare flow={flow} />}
      {showing && <FlowShown content={showing} group={group} />}
      {error && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {error.message}
        </p>
      )}
    </Card>
  );
}

function FlowForm({
  flow,
  taken,
  group,
  library,
  builtinStages,
  onDone,
}: {
  flow: LibraryFlow | undefined;
  taken: string[];
  group: string | undefined;
  library: string[];
  builtinStages: { name: string; title: string; kind?: "review" | "check" }[];
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [problem, setProblem] = useState<string>();
  const [yamlProblem, setYamlProblem] = useState<string>();
  const save = useMutation({
    mutationFn: ({ name, value }: { name: string; value: Parameters<typeof setFlowDraft>[1] }) =>
      setFlowDraft(name, value, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onDone();
    },
  });
  // A change starts from the draft, or else from the latest version.
  const start = flow?.draft ?? flow?.versions.at(-1);
  const [draft, setDraft] = useState<FlowDraft>(() => ({
    stages: (start?.stages ?? {}) as FlowDraft["stages"],
    ...(Array.isArray(start?.edges) && { edges: start.edges }),
  }));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(undefined);
    const data = new FormData(event.currentTarget);
    const name = flow?.name ?? String(data.get("name") ?? "").trim();
    if (flow === undefined && taken.includes(name)) {
      setProblem(`There is a flow ${name} already: change that one.`);
      return;
    }
    if (yamlProblem !== undefined) {
      setProblem(yamlProblem);
      return;
    }
    if (Object.keys(draft.stages).length === 0) {
      setProblem("Add its stages first.");
      return;
    }
    const title = String(data.get("title") ?? "").trim();
    const description = String(data.get("description") ?? "").trim();
    save.mutate({
      name,
      value: {
        title: title || null,
        description: description || null,
        stages: draft.stages,
        ...(draft.edges !== undefined && { edges: draft.edges }),
      },
    });
  };
  return (
    <Card className="mb-3 p-4">
      <form onSubmit={submit} className="space-y-3">
        {flow === undefined && (
          <div className="space-y-1">
            <label htmlFor="library-flow-name" className="block text-sm">
              Name, as projects name it: <code>org://&lt;name&gt;</code>
            </label>
            <Input
              id="library-flow-name"
              name="name"
              required
              maxLength={63}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              placeholder="standard"
            />
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="library-flow-title" className="block text-sm">
              Title
            </label>
            <Input
              id="library-flow-title"
              name="title"
              maxLength={200}
              defaultValue={flow?.title ?? ""}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="library-flow-description" className="block text-sm">
              What it is for
            </label>
            <Input
              id="library-flow-description"
              name="description"
              maxLength={2000}
              defaultValue={flow?.description ?? ""}
            />
          </div>
        </div>
        <FlowEditor
          value={draft}
          onChange={setDraft}
          check={(flow) => checkFlow(flow, group)}
          scope={`policies:${group ?? ""}`}
          library={library}
          builtin={builtinStages}
          onYamlProblem={setYamlProblem}
        />
        {(problem ?? (save.isError ? save.error.message : undefined)) && (
          <p role="alert" className="text-destructive text-sm">
            {problem ?? save.error?.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            Save the draft
          </Button>
          <Button type="button" variant="outline" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}
