import type { SettingsView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { settingsQuery, storeSettings } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

/** A setting that is a mapping of names to lists, such as `networks` and `approvers`. */
export interface NamedListsKind {
  key: "networks" | "approvers";
  title: string;
  /** The anchor of the section, for the settings index. */
  id: string;
  description: ReactNode;
  /** One entry, as the button says it: "network profile". */
  one: string;
  /** "a" or "an", before `one`. */
  article: "a" | "an";
  nameLabel: string;
  namePlaceholder: string;
  /** Why a name is wrong, or undefined. */
  checkName: (name: string) => string | undefined;
  itemsLabel: string;
  itemsPlaceholder: string;
  /** Why an item is wrong, or undefined. */
  checkItem: (item: string) => string | undefined;
}

const LABEL = /[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?/.source;
const HOST = new RegExp(`^(\\*\\.)?${LABEL}(\\.${LABEL})*$`);

export const NETWORKS: NamedListsKind = {
  key: "networks",
  title: "Network profiles",
  id: "networks",
  description: (
    <>
      The hosts a stage may reach that names the profile in its <code>factory.yaml</code> (
      <code>network: npm</code>), through the egress proxy. A stage without one reaches no other
      hosts. The Library can narrow which profiles projects may use.
    </>
  ),
  one: "network profile",
  article: "a",
  nameLabel: "Name",
  namePlaceholder: "pypi",
  checkName: (name) =>
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)
      ? undefined
      : "the name: lowercase letters, digits and dashes",
  itemsLabel: "Hosts, separated by commas",
  itemsPlaceholder: "pypi.org, files.pythonhosted.org",
  checkItem: (host) =>
    HOST.test(host.toLowerCase())
      ? undefined
      : `${host}: a hostname, or *. and a hostname, without https:// or a path`,
};

export const APPROVERS: NamedListsKind = {
  key: "approvers",
  title: "Approver groups",
  id: "approvers",
  description: (
    <>
      Who stands behind <code>role:</code> and <code>group:</code> approvers in a project's{" "}
      <code>factory.yaml</code> (<code>approvers: [role:ops]</code>): the e-mail addresses of people
      who may decide such a gate. <code>user:</code> approvers need no entry here.
    </>
  ),
  one: "approver group",
  article: "an",
  nameLabel: "As named in factory.yaml",
  namePlaceholder: "role:ops",
  checkName: (name) =>
    /^(role|group):\S+$/.test(name) ? undefined : "the name starts with role: or group:",
  itemsLabel: "E-mail addresses or logins, separated by commas",
  itemsPlaceholder: "ada@example.com, grace@example.com",
  checkItem: () => undefined,
};

const object = (value: unknown): Record<string, string[]> =>
  typeof value === "object" && value !== null ? (value as Record<string, string[]>) : {};

/** The entries of a setting such as `networks`, and a form to add, change or remove one. */
export function NamedLists({
  kind,
  view,
  onStored,
}: {
  kind: NamedListsKind;
  view: SettingsView;
  onStored: (version: number) => void;
}) {
  const entries = Object.entries(object(view.settings[kind.key])).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const fixed = view.locked || view.sources[kind.key] === "file";
  const [editing, setEditing] = useState<string | null>(null);

  return (
    <section className="mb-6 max-w-4xl" aria-labelledby={kind.id}>
      <h2 id={kind.id} className="mb-2 font-medium text-base">
        {kind.title}
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">{kind.description}</p>
      {fixed && (
        <p className="mb-3 text-muted-foreground text-sm">
          {view.locked
            ? "The settings are locked."
            : `nightmill.yaml sets ${kind.key}; change it there.`}
        </p>
      )}
      <Card className="divide-y">
        {entries.length === 0 && editing !== "" && (
          <p className="p-4 text-muted-foreground text-sm">None yet.</p>
        )}
        {entries.map(([name, items]) =>
          editing === name ? (
            <EntryForm
              key={name}
              kind={kind}
              name={name}
              items={items}
              onDone={(version) => {
                setEditing(null);
                if (version !== undefined) onStored(version);
              }}
            />
          ) : (
            <div key={name} className="flex flex-wrap items-center gap-2 p-4 text-sm">
              <code className="font-medium">{name}</code>
              <span className="text-muted-foreground">{items.join(", ")}</span>
              {!fixed && editing === null && (
                <Button
                  className="ml-auto h-8"
                  variant="outline"
                  aria-label={`Change ${name}`}
                  onClick={() => setEditing(name)}
                >
                  Change…
                </Button>
              )}
            </div>
          ),
        )}
        {editing === "" && (
          <EntryForm
            kind={kind}
            names={entries.map(([name]) => name)}
            onDone={(version) => {
              setEditing(null);
              if (version !== undefined) onStored(version);
            }}
          />
        )}
      </Card>
      {!fixed && editing === null && (
        <Button className="mt-3" variant="outline" onClick={() => setEditing("")}>
          Add {kind.article} {kind.one}
        </Button>
      )}
    </section>
  );
}

function EntryForm({
  kind,
  name: current,
  items: currentItems,
  names = [],
  onDone,
}: {
  kind: NamedListsKind;
  name?: string;
  items?: string[];
  names?: string[];
  onDone: (version?: number) => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(current ?? "");
  const [items, setItems] = useState(currentItems?.join(", ") ?? "");
  const id = `${kind.id}-${current ?? "new"}`;

  const store = async (change: (all: Record<string, string[]>) => string) => {
    const settings = await client.fetchQuery(settingsQuery);
    // From the effective value: the default (such as `npm`) stays unless it is removed.
    const all = { ...object(settings.settings[kind.key]) };
    const comment = change(all);
    const next = { ...settings.stored, [kind.key]: all };
    return storeSettings({ base: settings.version, settings: next, comment });
  };
  const done = async (result: { version: number }) => {
    await client.invalidateQueries({ queryKey: settingsQuery.queryKey });
    onDone(result.version);
  };
  const save = useMutation({
    mutationFn: () => {
      const key = name.trim();
      const wrong = kind.checkName(key);
      if (wrong) throw new Error(wrong);
      if (current === undefined && names.includes(key)) {
        throw new Error(`there is ${kind.article} ${kind.one} ${key} already`);
      }
      const list = [
        ...new Set(
          items
            .split(/[\s,]+/)
            .map((item) => item.trim())
            .filter((item) => item !== ""),
        ),
      ];
      if (list.length === 0) throw new Error(`${kind.itemsLabel}: at least one`);
      for (const item of list) {
        const why = kind.checkItem(item);
        if (why) throw new Error(why);
      }
      return store((all) => {
        all[key] = list;
        return `${kind.key}: ${current === undefined ? "added" : "changed"} ${key}`;
      });
    },
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: () =>
      store((all) => {
        delete all[current ?? ""];
        return `${kind.key}: removed ${current}`;
      }),
    onSuccess: done,
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  const error = save.error ?? remove.error;

  return (
    <form onSubmit={submit} className="space-y-3 p-4">
      <div className="space-y-1">
        <label htmlFor={`${id}-name`} className="block text-sm">
          {kind.nameLabel}
        </label>
        <Input
          id={`${id}-name`}
          value={name}
          disabled={current !== undefined}
          placeholder={kind.namePlaceholder}
          onChange={(event) => setName(event.target.value)}
          className="max-w-xs"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-items`} className="block text-sm">
          {kind.itemsLabel}
        </label>
        <Input
          id={`${id}-items`}
          value={items}
          placeholder={kind.itemsPlaceholder}
          onChange={(event) => setItems(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending || remove.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        {current !== undefined && (
          <Button
            type="button"
            variant="outline"
            className="ml-auto"
            disabled={save.isPending || remove.isPending}
            onClick={() => {
              if (window.confirm(`Remove the ${kind.one} ${current}?`)) remove.mutate();
            }}
          >
            Remove
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error.message}
        </p>
      )}
    </form>
  );
}
