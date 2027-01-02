import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { parse, stringify } from "yaml";
import {
  type PoliciesView,
  removeLibraryStage,
  setLibraryStage,
  testLibraryStage,
} from "../lib/api.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";
import { Textarea } from "./ui/textarea.js";

type LibraryStage = PoliciesView["stages"][number];

const EXAMPLE = `kind: review
description: PCI DSS review
prompt: repo://.nightmill/pci-review.md
when: { paths: ["payments/**"] }
onFail: { block: true }
`;

/**
 * The organization's library of stages: a project's `factory.yaml` takes one
 * with `uses: org://<name>`, with all its settings.
 */
export function StageLibrarySection({
  stages,
  group,
  changeable,
}: {
  stages: LibraryStage[];
  /** The project group it belongs to; left out: all projects. */
  group: string | undefined;
  changeable: boolean;
}) {
  const [editing, setEditing] = useState<LibraryStage | "new">();
  return (
    <section className="mb-8" aria-labelledby="stages-title">
      <h2 id="stages-title" className="font-semibold text-lg">
        Library of stages
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Stages that projects{group ? ` in ${group}` : ""} take into their pipeline with{" "}
        <code>uses: org://&lt;name&gt;</code> in their <code>factory.yaml</code>, with all the
        settings here; a project adds only a <code>description</code>. Each change makes a new
        version, which projects take at once; one that pins a version, as{" "}
        <code>uses: org://&lt;name&gt;@2</code>, keeps it. Write them as <code>factory.yaml</code>{" "}
        writes a stage. What depends on a project's pipeline, such as its suites, is checked where
        it is used.
      </p>
      {editing !== undefined && (
        <StageForm
          stage={editing === "new" ? undefined : editing}
          taken={stages.map(({ name }) => name)}
          group={group}
          onDone={() => setEditing(undefined)}
        />
      )}
      {stages.length === 0 && editing === undefined && (
        <Card className="mb-3 p-4 text-sm">
          No stages yet. Start with a check every project of a kind needs, such as a review for
          payment code.
        </Card>
      )}
      <div className="space-y-3">
        {stages.map((stage) => (
          <StageCard
            key={stage.name}
            stage={stage}
            group={group}
            changeable={changeable}
            onEdit={() => setEditing(stage)}
          />
        ))}
      </div>
      {changeable && editing === undefined && (
        <Button className="mt-3" onClick={() => setEditing("new")}>
          Add a stage
        </Button>
      )}
    </section>
  );
}

function StageCard({
  stage,
  group,
  changeable,
  onEdit,
}: {
  stage: LibraryStage;
  group: string | undefined;
  changeable: boolean;
  onEdit: () => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeLibraryStage(stage.name, group),
    onSuccess: () => client.invalidateQueries({ queryKey: ["policies"] }),
  });
  const reference = `org://${stage.name}`;
  const kind = typeof stage.stage.kind === "string" ? stage.stage.kind : undefined;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{stage.name}</h3>
        <Badge>
          <code>uses: {reference}</code>
        </Badge>
        {kind && <Badge tone="info">{kind}</Badge>}
        <Badge>version {stage.version}</Badge>
        {stage.pack && <Badge tone="info">from the pack {stage.pack}</Badge>}
        {changeable && !stage.pack && (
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
                    `Remove ${stage.name}? A project whose factory.yaml uses ${reference} stops until it no longer does.`,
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
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap text-muted-foreground text-sm">
        {stringify(stage.stage)}
      </pre>
      {stage.earlier.length > 0 && (
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer">
            Earlier versions ({stage.earlier.length}): a project pins one with{" "}
            <code>uses: {reference}@&lt;version&gt;</code>
          </summary>
          <ul className="mt-2 space-y-2">
            {stage.earlier.map((earlier) => (
              <li key={earlier.version}>
                <p className="font-medium">
                  Version {earlier.version}
                  {earlier.replacedAt && (
                    <span className="font-normal text-muted-foreground">
                      {" "}
                      · replaced {new Date(earlier.replacedAt).toLocaleString()}
                      {earlier.replacedBy ? ` by ${earlier.replacedBy}` : ""}
                    </span>
                  )}
                </p>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-muted-foreground">
                  {stringify(earlier.stage)}
                </pre>
              </li>
            ))}
          </ul>
        </details>
      )}
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {remove.error.message}
        </p>
      )}
    </Card>
  );
}

function StageForm({
  stage,
  taken,
  group,
  onDone,
}: {
  stage: LibraryStage | undefined;
  taken: string[];
  group: string | undefined;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [problem, setProblem] = useState<string>();
  const [text, setText] = useState(stage ? stringify(stage.stage) : "");
  const [nameText, setNameText] = useState("");
  // An external stage can be tried before it is saved: nothing changes in the other system.
  const external = (() => {
    try {
      const value = parse(text) as unknown;
      return typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        (value as { kind?: unknown }).kind === "external"
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const test = useMutation({
    mutationFn: (value: Record<string, unknown>) =>
      testLibraryStage(stage?.name ?? (nameText.trim() || "test"), value),
  });
  const save = useMutation({
    mutationFn: ({ name, value }: { name: string; value: Record<string, unknown> }) =>
      setLibraryStage(name, value, group),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onDone();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(undefined);
    const data = new FormData(event.currentTarget);
    const name = stage?.name ?? String(data.get("name") ?? "").trim();
    if (stage === undefined && taken.includes(name)) {
      setProblem(`There is a stage ${name} already: change that one.`);
      return;
    }
    let value: unknown;
    try {
      value = parse(String(data.get("stage") ?? ""));
    } catch (error) {
      setProblem(`That is no YAML: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      setProblem("Write the stage's fields, such as kind: review.");
      return;
    }
    save.mutate({ name, value: value as Record<string, unknown> });
  };
  return (
    <Card className="mb-3 p-4">
      <form onSubmit={submit} className="space-y-3">
        {stage === undefined && (
          <div className="space-y-1">
            <label htmlFor="library-stage-name" className="block text-sm">
              Name, as projects use it: <code>org://&lt;name&gt;</code>
            </label>
            <Input
              id="library-stage-name"
              name="name"
              required
              maxLength={63}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              placeholder="pci-review"
              value={nameText}
              onChange={(event) => setNameText(event.target.value)}
            />
          </div>
        )}
        <div className="space-y-1">
          <label htmlFor="library-stage-yaml" className="block text-sm">
            {stage ? `The stage ${stage.name}` : "The stage"}, as in <code>factory.yaml</code>
          </label>
          <Textarea
            id="library-stage-yaml"
            name="stage"
            required
            rows={8}
            className="font-mono"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={EXAMPLE}
          />
        </div>
        {test.data && (
          <p role="status" className={test.data.ok ? "text-sm" : "text-destructive text-sm"}>
            {test.data.ok ? "The test call worked: " : "The test call failed: "}
            {test.data.said}
          </p>
        )}
        {test.isError && (
          <p role="alert" className="text-destructive text-sm">
            {test.error.message}
          </p>
        )}
        {(problem ?? (save.isError ? save.error.message : undefined)) && (
          <p role="alert" className="text-destructive text-sm">
            {problem ?? save.error?.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
          {external && external.pipeline === undefined && (
            <Button
              type="button"
              variant="outline"
              disabled={test.isPending}
              onClick={() => test.mutate(external)}
            >
              {test.isPending ? "Calling…" : "Send a test call"}
            </Button>
          )}
          <Button type="button" variant="outline" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}
