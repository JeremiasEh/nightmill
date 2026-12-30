import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { type ModelAccessView, type ModelRules, modelAccessQuery } from "../lib/api.js";
import {
  allowedModels,
  KIND_TITLES,
  modelAllowed,
  type ProviderModels,
  providerOf,
  readyProviders,
  useModelCatalog,
} from "../lib/models.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";

/** What Anthropic's providers start with: the strong model, and a fast one that rates changes. */
const CLAUDE = { default: "claude-opus-5-5", fast: "claude-haiku-5-5" };

/** Claude's models as the aliases to start with, through the first Anthropic provider set up. */
export function suggestModels(status: ModelAccessView | undefined): {
  aliases: Record<string, string>;
  providers: string[];
} {
  const ready = readyProviders(status);
  const first = ready.find(({ kind }) => kind === "anthropic")?.name;
  return {
    aliases: first
      ? { default: `${first}/${CLAUDE.default}`, fast: `${first}/${CLAUDE.fast}` }
      : {},
    providers: ready.map(({ name }) => name),
  };
}

const ALIAS = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MODEL_NAME = /^[^\s/*][^\s*]*\*?$/;
/** Beyond this many, a provider's models can be filtered. */
const MANY = 10;

/**
 * Model aliases and the models allowed, for all projects, a project group or
 * one project: the models each provider offers are ticked, others are added
 * by name, and the aliases choose among those allowed. `default` is what a
 * stage uses without a model of its own, `fast` rates changes.
 */
export function ModelRulesForm({
  id,
  value,
  inherited,
  changeable,
  submitLabel = "Save the models",
  onSave,
  saving,
  error,
}: {
  /** Prefix of the fields' ids, unique on the page. */
  id: string;
  value: ModelRules;
  /** What applies without these: what all projects get, for a group or a project. */
  inherited?: ModelRules;
  changeable: boolean;
  submitLabel?: string;
  onSave: (models: ModelRules) => void;
  saving: boolean;
  error?: string | undefined;
}) {
  const catalog = useModelCatalog(changeable);
  const suggested = suggestModels(
    useQuery({ ...modelAccessQuery, enabled: changeable, retry: false }).data,
  );
  const start = Object.entries(value.aliases);
  const [rows, setRows] = useState<[string, string][]>(
    start.length > 0
      ? start
      : [
          ["default", ""],
          ["fast", ""],
        ],
  );
  const [allowed, setAllowed] = useState<string[]>(value.allowed);
  const [problem, setProblem] = useState<string>();
  const parent = inherited?.allowed ?? [];

  // Every provider set up, and those the models here name.
  const named = [...allowed, ...rows.map(([, model]) => model)].filter((model) =>
    model.includes("/"),
  );
  const providers: ProviderModels[] = [...catalog];
  for (const model of named) {
    const name = providerOf(model);
    if (!providers.some((provider) => provider.name === name)) {
      providers.push({ name, kind: "custom", models: [] });
    }
  }
  const offered = providers.map((provider) => ({
    ...provider,
    models: [
      ...new Set([
        ...provider.models.filter((model) => modelAllowed(model, parent)),
        ...named.filter((model) => providerOf(model) === provider.name && !model.endsWith("*")),
      ]),
    ],
  }));
  // What the aliases may choose: what is allowed here, or above, or else all.
  const choices = allowedModels(offered, [allowed.length > 0 ? allowed : parent]);

  const toggle = (entry: string, on: boolean) =>
    setAllowed(on ? [...allowed, entry] : allowed.filter((each) => each !== entry));
  const empty = rows.every(([, model]) => model === "");
  const canSuggest = empty && Object.keys(suggested.aliases).length > 0 && inherited === undefined;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const aliases: Record<string, string> = {};
    for (const [name, model] of rows) {
      const alias = name.trim();
      if (model === "") continue;
      if (!ALIAS.test(alias))
        return setProblem(`${alias || "An alias"}: use lowercase letters, digits and dashes`);
      if (allowed.length > 0 && !modelAllowed(model, allowed))
        return setProblem(`${alias}: ${model} is not among the allowed models; tick it first`);
      aliases[alias] = model;
    }
    setProblem(undefined);
    onSave({ aliases, allowed });
  };

  return (
    <form onSubmit={submit} className="space-y-6">
      <fieldset disabled={!changeable} className="space-y-3">
        <legend className="font-medium">Allowed models</legend>
        <p className="text-muted-foreground text-sm">
          {inherited
            ? "Tick only to narrow them: the models ticked here replace those allowed for all projects. Nothing ticked: those apply."
            : "Tick the models projects may use. Nothing ticked: any model of the providers set up under Settings → Setup checklist → Model access."}{" "}
          A project that names another model uses its <code>default</code> instead, and says so.
        </p>
        {offered.length === 0 ? (
          <AnyModel id={id} onAdd={(entry) => setAllowed([...allowed, entry])} />
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {offered.map((provider) => (
              <ProviderTile
                key={provider.name}
                id={`${id}-${provider.name}`}
                provider={provider}
                allowed={allowed}
                parent={parent}
                changeable={changeable}
                onToggle={toggle}
              />
            ))}
          </div>
        )}
      </fieldset>

      <fieldset disabled={!changeable} className="space-y-3">
        <legend className="font-medium">Default models</legend>
        <p className="text-muted-foreground text-sm">
          <code>default</code> is what a stage uses without a model of its own; <code>fast</code>{" "}
          rates changes, where a project lets the risk decide. Others are names a{" "}
          <code>factory.yaml</code> can use, such as <code>model: strong</code>.
        </p>
        {rows.map(([name, model], index) => {
          const fixed = index < 2 && (name === "default" || name === "fast");
          const options = model === "" || choices.includes(model) ? choices : [model, ...choices];
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place
            <div key={index} className="flex flex-wrap items-end gap-2">
              {fixed ? (
                <span className="w-32 pb-2 font-mono text-sm">{name}</span>
              ) : (
                <div className="space-y-1">
                  <label htmlFor={`${id}-alias-${index}`} className="block text-xs">
                    Alias
                  </label>
                  <Input
                    id={`${id}-alias-${index}`}
                    className="w-32"
                    value={name}
                    onChange={(event) =>
                      setRows(
                        rows.map((row, at) => (at === index ? [event.target.value, row[1]] : row)),
                      )
                    }
                  />
                </div>
              )}
              <div className="min-w-64 flex-1 space-y-1">
                <label
                  htmlFor={`${id}-model-${index}`}
                  className={fixed ? "sr-only" : "block text-xs"}
                >
                  Model for {name || "this alias"}
                </label>
                <select
                  id={`${id}-model-${index}`}
                  value={model}
                  onChange={(event) =>
                    setRows(
                      rows.map((row, at) => (at === index ? [row[0], event.target.value] : row)),
                    )
                  }
                  className="h-9 w-full rounded-md border bg-card px-2 text-sm"
                >
                  <option value="">
                    {inherited
                      ? `as for all projects${inherited.aliases[name] ? `: ${inherited.aliases[name]}` : ""}`
                      : "none"}
                  </option>
                  {options.map((choice) => (
                    <option key={choice} value={choice}>
                      {choice}
                      {modelAllowed(choice, allowed) ? "" : " (not allowed)"}
                    </option>
                  ))}
                </select>
              </div>
              {changeable && !fixed && (
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={`Remove the alias ${name}`}
                  onClick={() => setRows(rows.filter((_, at) => at !== index))}
                >
                  Remove
                </Button>
              )}
            </div>
          );
        })}
        {changeable && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => setRows([...rows, ["", ""]])}>
              Add an alias
            </Button>
            {canSuggest && (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setRows(rows.map(([name, model]) => [name, suggested.aliases[name] ?? model]))
                }
              >
                Use Claude's: {suggested.aliases.default}
              </Button>
            )}
          </div>
        )}
        {choices.length === 0 && (
          <p className="text-muted-foreground text-sm">
            No models to choose from yet: set up a provider under Settings → Setup checklist → Model
            access, or add a model by name above.
          </p>
        )}
      </fieldset>
      {(problem ?? error) && (
        <p role="alert" className="text-destructive text-sm">
          {problem ?? error}
        </p>
      )}
      {changeable && (
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : submitLabel}
        </Button>
      )}
    </form>
  );
}

/** One provider: its models to tick, all of them at once, or one added by name. */
function ProviderTile({
  id,
  provider,
  allowed,
  parent,
  changeable,
  onToggle,
}: {
  id: string;
  provider: ProviderModels;
  allowed: string[];
  parent: readonly string[];
  changeable: boolean;
  onToggle: (entry: string, on: boolean) => void;
}) {
  const [filter, setFilter] = useState("");
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string>();
  const every = `${provider.name}/*`;
  const all = allowed.includes(every);
  // Patterns of this provider other than all of it, such as `openai/gpt-5*`.
  const patterns = allowed.filter(
    (entry) => entry !== every && entry.endsWith("*") && providerOf(entry) === provider.name,
  );
  const mine = allowed.filter((entry) => providerOf(entry) === provider.name);
  const status = all
    ? "every model"
    : mine.length > 0
      ? `${mine.length} allowed`
      : allowed.length > 0
        ? "none allowed"
        : "no limit yet";
  const shown = provider.models.filter((model) =>
    model.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const add = () => {
    const typedName = typed.trim();
    const name = typedName.startsWith(`${provider.name}/`)
      ? typedName.slice(provider.name.length + 1)
      : typedName;
    if (!MODEL_NAME.test(name)) {
      setProblem("Type the model's name, such as gpt-x; a * at the end stands for the rest");
      return;
    }
    const entry = `${provider.name}/${name}`;
    if (!modelAllowed(entry, parent)) {
      setProblem(`${entry} is not allowed for all projects`);
      return;
    }
    setProblem(undefined);
    setTyped("");
    if (!allowed.includes(entry)) onToggle(entry, true);
  };
  return (
    <fieldset className="space-y-2 rounded-lg border bg-card p-3" aria-labelledby={`${id}-title`}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={`${id}-title`} className="font-medium">
          {provider.name}
          <span className="ml-2 font-normal text-muted-foreground text-xs">
            {KIND_TITLES[provider.kind]}
          </span>
        </h3>
        <span className="text-muted-foreground text-xs">{status}</span>
      </div>
      {modelAllowed(every, parent) && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={all}
            onChange={(event) => onToggle(every, event.target.checked)}
          />
          Every model of {provider.name}, also new ones
        </label>
      )}
      {!all && (
        <>
          {provider.models.length > MANY && (
            <Input
              type="search"
              aria-label={`Filter the models of ${provider.name}`}
              placeholder="Filter…"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              className="h-8"
            />
          )}
          {provider.models.length > 0 ? (
            <div className="grid max-h-60 gap-x-3 gap-y-1 overflow-y-auto sm:grid-cols-2">
              {shown.map((model) => (
                <label key={model} className="flex min-w-0 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    aria-label={`Allow ${model}`}
                    checked={allowed.includes(model)}
                    onChange={(event) => onToggle(model, event.target.checked)}
                  />
                  <span className="truncate font-mono text-xs" title={model}>
                    {model.slice(provider.name.length + 1)}
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">
              It lists no models: add those you use by name.
            </p>
          )}
          {patterns.map((pattern) => (
            <label key={pattern} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked onChange={() => onToggle(pattern, false)} />
              <span className="font-mono text-xs">{pattern}</span>
            </label>
          ))}
          {changeable && (
            <div className="flex gap-2">
              <Input
                aria-label={`Another model of ${provider.name}`}
                placeholder="Another model, by name"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    add();
                  }
                }}
                className="h-8"
              />
              <Button type="button" variant="outline" className="h-8" onClick={add}>
                Add
              </Button>
            </div>
          )}
          {problem && (
            <p role="alert" className="text-destructive text-xs">
              {problem}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}

/** Where no provider is known: a model added by its full name. */
function AnyModel({ id, onAdd }: { id: string; onAdd: (entry: string) => void }) {
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string>();
  const add = () => {
    const entry = typed.trim();
    if (!/^[a-z0-9][a-z0-9-]*\/(?:[^\s*]+\*?|\*)$/.test(entry)) {
      setProblem("Name it as <provider>/<model>, such as openai/gpt-x, or <provider>/*");
      return;
    }
    setProblem(undefined);
    setTyped("");
    onAdd(entry);
  };
  return (
    <div className="space-y-1">
      <label htmlFor={`${id}-any`} className="block text-sm">
        A model by name
      </label>
      <div className="flex gap-2">
        <Input
          id={`${id}-any`}
          placeholder="openai/gpt-x or ollama/*"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
        <Button type="button" variant="outline" onClick={add}>
          Add
        </Button>
      </div>
      {problem && (
        <p role="alert" className="text-destructive text-xs">
          {problem}
        </p>
      )}
    </div>
  );
}
