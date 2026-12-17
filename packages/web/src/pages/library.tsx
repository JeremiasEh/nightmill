import type { LibraryView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import { libraryQuery, removePrinciple, sessionQuery, setPrinciple } from "../lib/api.js";

type Principle = LibraryView["principles"][number];

/** What the organization gives all of its projects: for now, principles. */
export function LibraryPage() {
  const { data: session } = useQuery(sessionQuery);
  const library = useQuery(libraryQuery);
  const [editing, setEditing] = useState<Principle | "new">();
  const admin = session?.role === "admin";
  const changeable = admin && library.data?.changeable === true;

  return (
    <>
      <title>Library · nightmill</title>
      <h1 className="font-semibold text-xl">Library</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        Principles of your organization for the agents of every project, besides those in each
        repository: how you write code, what is never allowed. A <strong>required</strong> one goes
        to every project. A project takes the others by naming them in its <code>factory.yaml</code>
        , as <code>principles: [org://&lt;name&gt;]</code>, or all of them with{" "}
        <code>extends: org://defaults</code>. Every change is a new version of the settings, and
        nightmill restarts to apply it.
      </p>
      {library.isError && <Message error>Cannot load the library: {library.error.message}</Message>}
      {library.data && !library.data.changeable && admin && (
        <Message>nightmill.yaml sets the library, or locks the settings: change it there.</Message>
      )}
      {editing !== undefined && (
        <PrincipleForm
          principle={editing === "new" ? undefined : editing}
          taken={library.data?.principles.map(({ name }) => name) ?? []}
          onDone={() => setEditing(undefined)}
        />
      )}
      {library.data && library.data.principles.length === 0 && editing === undefined && (
        <Card className="mb-4 p-4 text-sm">
          No principles yet. Start with what every change must respect, such as how secrets are
          handled, or how errors are reported.
        </Card>
      )}
      <div className="space-y-3">
        {library.data?.principles.map((principle) => (
          <PrincipleCard
            key={principle.name}
            principle={principle}
            changeable={changeable}
            onEdit={() => setEditing(principle)}
          />
        ))}
      </div>
      {changeable && editing === undefined && (
        <Button className="mt-4" onClick={() => setEditing("new")}>
          Add a principle
        </Button>
      )}
    </>
  );
}

function PrincipleCard({
  principle,
  changeable,
  onEdit,
}: {
  principle: Principle;
  changeable: boolean;
  onEdit: () => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removePrinciple(principle.name),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">{principle.name}</h2>
        {principle.required ? (
          <Badge tone="info">required: every project</Badge>
        ) : (
          <Badge>
            optional: <code>org://{principle.name}</code>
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
                    `Remove ${principle.name}? A project that names org://${principle.name} stops until its factory.yaml no longer does.`,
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
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap font-sans text-muted-foreground text-sm">
        {principle.text}
      </pre>
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {remove.error.message}
        </p>
      )}
    </Card>
  );
}

function PrincipleForm({
  principle,
  taken,
  onDone,
}: {
  principle: Principle | undefined;
  taken: string[];
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(principle?.name ?? "");
  const save = useMutation({
    mutationFn: (input: { name: string; text: string; required: boolean }) =>
      setPrinciple(input.name, { text: input.text, required: input.required }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["library"] });
      onDone();
    },
  });
  const clash = principle === undefined && taken.includes(name);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save.mutate({
      name: name.trim(),
      text: String(data.get("text") ?? ""),
      required: data.get("required") === "on",
    });
  };

  return (
    <Card className="mb-4 p-4">
      <form onSubmit={submit} className="space-y-4">
        <h2 className="font-medium">
          {principle ? `Change ${principle.name}` : "Add a principle"}
        </h2>
        {principle === undefined && (
          <div className="space-y-2">
            <label htmlFor="principle-name" className="block text-sm">
              Name
            </label>
            <Input
              id="principle-name"
              value={name}
              onChange={(event) => setName(event.target.value.toLowerCase())}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              placeholder="security"
              aria-describedby="principle-name-hint"
              required
            />
            <p id="principle-name-hint" className="text-muted-foreground text-xs">
              Lowercase letters, digits and dashes; projects name it as org://
              {name || "<name>"}.
            </p>
            {clash && (
              <p role="alert" className="text-destructive text-sm">
                There is a principle {name} already: change that one instead.
              </p>
            )}
          </div>
        )}
        <div className="space-y-2">
          <label htmlFor="principle-text" className="block text-sm">
            The principle, in Markdown
          </label>
          <Textarea
            id="principle-text"
            name="text"
            defaultValue={principle?.text}
            rows={12}
            placeholder={"# Secrets\n\nNever log or commit secrets. Read them from files…"}
            required
          />
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="required"
            defaultChecked={principle?.required ?? false}
            className="mt-1"
          />
          <span>Required: the agents of every project follow it, whatever they name.</span>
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
