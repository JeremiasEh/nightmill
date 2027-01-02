import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { parse, stringify } from "yaml";
import {
  dropFlowDraft,
  type PoliciesView,
  publishFlow,
  removeFlow,
  setFlowDraft,
} from "../lib/api.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";
import { Textarea } from "./ui/textarea.js";

type LibraryFlow = PoliciesView["flows"][number];
type BuiltinFlow = PoliciesView["builtinFlows"][number];

const EXAMPLE = `stages:
  build: { agent: developer }
  tests: { kind: tests, suites: [unit] }
  review: { agent: reviewer, verifies: true }
  merge: { kind: merge }
edges:
  - build -> tests
  - tests -> review
  - review -> merge
`;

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
}: {
  flows: LibraryFlow[];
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
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap text-muted-foreground text-sm">
                  {yamlOf(flow)}
                </pre>
              </Card>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

/** A flow's stages and edges, as `factory.yaml` writes them. */
function yamlOf(content: { stages: Record<string, unknown>; edges: unknown[] | null }) {
  return stringify(content.edges === null ? { stages: content.stages } : content);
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
        {changeable && (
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
      </div>
      {showing && (
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap text-muted-foreground text-sm">
          {yamlOf(showing)}
        </pre>
      )}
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
  onDone,
}: {
  flow: LibraryFlow | undefined;
  taken: string[];
  group: string | undefined;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [problem, setProblem] = useState<string>();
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
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(undefined);
    const data = new FormData(event.currentTarget);
    const name = flow?.name ?? String(data.get("name") ?? "").trim();
    if (flow === undefined && taken.includes(name)) {
      setProblem(`There is a flow ${name} already: change that one.`);
      return;
    }
    let value: unknown;
    try {
      value = parse(String(data.get("flow") ?? ""));
    } catch (error) {
      setProblem(`That is no YAML: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      setProblem("Write the flow's stages, and its edges if it has any.");
      return;
    }
    const { stages, edges, ...rest } = value as Record<string, unknown>;
    const others = Object.keys(rest);
    if (others.length > 0) {
      setProblem(`A flow has only stages and edges, not ${others.join(", ")}.`);
      return;
    }
    if (typeof stages !== "object" || stages === null || Array.isArray(stages)) {
      setProblem("Write the flow's stages under stages:.");
      return;
    }
    if (edges !== undefined && !Array.isArray(edges)) {
      setProblem("Write the edges as a list, such as - build -> tests.");
      return;
    }
    const title = String(data.get("title") ?? "").trim();
    const description = String(data.get("description") ?? "").trim();
    save.mutate({
      name,
      value: {
        title: title || null,
        description: description || null,
        stages: stages as Record<string, unknown>,
        ...(edges !== undefined && { edges }),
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
        <div className="space-y-1">
          <label htmlFor="library-flow-yaml" className="block text-sm">
            Its <code>stages</code> and <code>edges</code>, as in <code>factory.yaml</code>
          </label>
          <Textarea
            id="library-flow-yaml"
            name="flow"
            required
            rows={12}
            className="font-mono"
            defaultValue={start ? yamlOf(start) : ""}
            placeholder={EXAMPLE}
          />
        </div>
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
