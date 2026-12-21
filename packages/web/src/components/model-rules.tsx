import { useQueries, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
  type ModelAccessView,
  type ModelRules,
  modelAccessQuery,
  providerModelsQuery,
} from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";

/** What Anthropic's providers start with: the strong model, and a fast one that rates changes. */
const CLAUDE = { default: "claude-opus-5-5", fast: "claude-haiku-5-5" };
const MORE_CLAUDE = ["claude-sonnet-5-5", "claude-fable-5-2"];

/**
 * Models to suggest, from the providers that can be used: Claude's by name;
 * for the others, the provider, for which a model has to be named.
 */
export function suggestModels(status: ModelAccessView | undefined): {
  aliases: Record<string, string>;
  models: string[];
  providers: string[];
} {
  if (status === undefined) return { aliases: {}, models: [], providers: [] };
  const managed = status.managed ?? {};
  const names = [...new Set([...Object.keys(status.credentials), ...Object.keys(managed)])];
  const ready = names.filter((name) => status.credentials[name]?.source !== "missing");
  const claude = ready.filter((name) => (managed[name]?.kind ?? name) === "anthropic");
  const first = claude[0];
  return {
    aliases: first
      ? { default: `${first}/${CLAUDE.default}`, fast: `${first}/${CLAUDE.fast}` }
      : {},
    models: claude.flatMap((name) =>
      [CLAUDE.default, CLAUDE.fast, ...MORE_CLAUDE].map((model) => `${name}/${model}`),
    ),
    providers: ready,
  };
}

/**
 * The models the ready providers list, as `<provider>/<model>`, to choose
 * from; providers that list none are left out, and their models are typed.
 */
export function useListedModels(providers: readonly string[], enabled = true): string[] {
  const lists = useQueries({
    queries: providers.map((name) => ({ ...providerModelsQuery(name), enabled })),
  });
  return providers.flatMap((name, index) =>
    (lists[index]?.data?.models ?? []).map((model) => `${name}/${model}`),
  );
}

const ALIAS = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MODEL = /^[a-z0-9][a-z0-9-]*\/\S+$/;
const PATTERN = /^[a-z0-9][a-z0-9-]*\/(?:[^\s*]+\*?|\*)$/;

/**
 * Model aliases and the models allowed, for all projects, a project group or
 * one project. `default` is what a stage uses without a model of its own,
 * `fast` rates changes.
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
  /** What applies without these, to show as placeholders. */
  inherited?: ModelRules;
  changeable: boolean;
  submitLabel?: string;
  onSave: (models: ModelRules) => void;
  saving: boolean;
  error?: string | undefined;
}) {
  const status = useQuery({ ...modelAccessQuery, enabled: changeable }).data;
  const suggested = suggestModels(status);
  const listed = useListedModels(suggested.providers, changeable);
  const choices = [
    ...new Set([...suggested.models, ...listed, ...suggested.providers.map((name) => `${name}/`)]),
  ];
  const start = Object.entries(value.aliases);
  const [rows, setRows] = useState<[string, string][]>(
    start.length > 0
      ? start
      : [
          ["default", ""],
          ["fast", ""],
        ],
  );
  const [allowed, setAllowed] = useState(value.allowed.join(", "));
  const [problem, setProblem] = useState<string>();
  const empty = rows.every(([, model]) => model.trim() === "");
  const canSuggest = empty && Object.keys(suggested.aliases).length > 0 && inherited === undefined;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const aliases: Record<string, string> = {};
    for (const [name, model] of rows) {
      const [alias, chosen] = [name.trim(), model.trim()];
      if (chosen === "") continue;
      if (!ALIAS.test(alias))
        return setProblem(`${alias || "An alias"}: use lowercase letters, digits and dashes`);
      if (!MODEL.test(chosen))
        return setProblem(`${alias}: use <provider>/<model>, such as openai/gpt-x`);
      aliases[alias] = chosen;
    }
    const list = allowed.split(/[\s,]+/).filter((each) => each !== "");
    const wrong = list.find((each) => !PATTERN.test(each));
    if (wrong !== undefined) return setProblem(`${wrong}: use <provider>/<model> or <provider>/*`);
    setProblem(undefined);
    onSave({ aliases, allowed: list });
  };
  const listId = `${id}-models`;

  return (
    <form onSubmit={submit} className="space-y-4">
      <datalist id={listId}>
        {choices.map((model) => (
          <option key={model} value={model} />
        ))}
      </datalist>
      <fieldset disabled={!changeable} className="space-y-3">
        <legend className="text-sm font-medium">Aliases</legend>
        {rows.map(([name, model], index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place
          <div key={index} className="flex flex-wrap items-end gap-2">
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
            <div className="min-w-64 flex-1 space-y-1">
              <label htmlFor={`${id}-model-${index}`} className="block text-xs">
                Model for {name || "this alias"}
              </label>
              <Input
                id={`${id}-model-${index}`}
                list={listId}
                value={model}
                placeholder={inherited?.aliases[name] ?? "<provider>/<model>"}
                onChange={(event) =>
                  setRows(
                    rows.map((row, at) => (at === index ? [row[0], event.target.value] : row)),
                  )
                }
              />
            </div>
            {changeable && (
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
        ))}
        {changeable && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => setRows([...rows, ["", ""]])}>
              Add an alias
            </Button>
            {canSuggest && (
              <Button
                type="button"
                variant="outline"
                onClick={() => setRows(Object.entries(suggested.aliases))}
              >
                Use Claude's: {suggested.aliases.default}
              </Button>
            )}
          </div>
        )}
        <p className="text-muted-foreground text-xs">
          <code>default</code> is what a stage uses without a model of its own; <code>fast</code>{" "}
          rates changes, where a project lets the risk decide. A <code>factory.yaml</code> uses
          others by name, such as <code>model: strong</code>, and can set its own.
        </p>
        <div className="space-y-1">
          <label htmlFor={`${id}-allowed`} className="block text-sm font-medium">
            Allowed models
          </label>
          <Input
            id={`${id}-allowed`}
            value={allowed}
            placeholder={inherited?.allowed.join(", ") || "Any model of the providers"}
            onChange={(event) => setAllowed(event.target.value)}
            aria-describedby={`${id}-allowed-hint`}
          />
          <p id={`${id}-allowed-hint`} className="text-muted-foreground text-xs">
            Separated by commas, such as <code>openai/*, anthropic/claude-haiku-*</code>: a{" "}
            <code>*</code> at the end stands for the rest. Empty: any. A project that names another
            model uses its <code>default</code> instead, and says so.
          </p>
        </div>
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
