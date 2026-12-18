import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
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
  sessionQuery,
  setLibraryEntry,
  setLibraryMcp,
  setLibraryMinimum,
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
    requiredLabel: string;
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
    requiredLabel: "Required: the agents of every project follow it, whatever they name.",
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
    requiredLabel: "Required: the agents of every project may use it.",
  },
};

/** What the organization gives all of its projects. */
export function LibraryPage() {
  const { data: session } = useQuery(sessionQuery);
  const library = useQuery(libraryQuery);
  const admin = session?.role === "admin";
  const changeable = admin && library.data?.changeable === true;

  return (
    <>
      <title>Library · nightmill</title>
      <h1 className="font-semibold text-xl">Library</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        What your organization gives the agents of every project. A <strong>required</strong> entry
        goes to every project; a project takes the others by name, or all of them with{" "}
        <code>extends: org://defaults</code> in its <code>factory.yaml</code>. Every change is a new
        version of the settings, and nightmill restarts to apply it.
      </p>
      {library.isError && <Message error>Cannot load the library: {library.error.message}</Message>}
      {library.data && !library.data.changeable && admin && (
        <Message>nightmill.yaml sets the library, or locks the settings: change it there.</Message>
      )}
      {library.data && (
        <>
          <Section kind="principles" entries={library.data.principles} changeable={changeable} />
          <Section kind="skills" entries={library.data.skills} changeable={changeable} />
          <McpSection servers={library.data.mcp} changeable={changeable} />
          <MinimumSection
            minimum={library.data.minimum}
            limited={library.data.limited}
            changeable={changeable}
          />
        </>
      )}
    </>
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
  changeable,
}: {
  minimum: LibraryView["minimum"];
  limited: LibraryView["limited"];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: setLibraryMinimum,
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save.mutate({
      gate: data.get("review") === "on" ? "review" : "auto",
      autoApprove: String(data.get("autoApprove")) as LibraryView["minimum"]["autoApprove"],
      autoMerge: data.get("autoMerge") === "on",
    });
  };
  return (
    <section className="mb-8" aria-labelledby="minimum-title">
      <h2 id="minimum-title" className="font-semibold text-lg">
        Minimum gates
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        What no project can go below, whatever its <code>factory.yaml</code> says. They only make
        pipelines stricter. High risk always waits for a human, and paths that must always count as
        high risk go under <code>risk.critical</code> in <code>nightmill.yaml</code>.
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

/** MCP servers every project may name, besides its own. */
function McpSection({ servers, changeable }: { servers: string[]; changeable: boolean }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: setLibraryMcp,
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
        Servers every project may name for its stages, as <code>mcp: [&lt;name&gt;]</code>, besides
        those its own <code>mcp</code> in <code>nightmill.yaml</code> allows. How to reach them, and
        which of their tools runs may call, stays in <code>egress.json</code>.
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
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeLibraryEntry(kind, entry.name),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  const reference = `org://${entry.name}`;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{entry.name}</h3>
        {entry.required ? (
          <Badge tone="info">required: every project</Badge>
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
  const client = useQueryClient();
  const words = KINDS[kind];
  const [name, setName] = useState(entry?.name ?? "");
  const save = useMutation({
    mutationFn: (input: { name: string } & Omit<Entry, "name">) => {
      const { name: entryName, ...body } = input;
      return setLibraryEntry(kind, entryName, body);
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
          <span>{words.requiredLabel}</span>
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
