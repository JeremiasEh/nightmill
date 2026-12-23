import { useState } from "react";
import { providerOf, useModelChoices } from "../lib/models.js";
import { Input } from "./ui/input.js";

/**
 * Chooses a model among those allowed, under Admin → Models: an alias, such
 * as `default`, or a model of a provider. A value that is no longer among them
 * stays, marked. Where nothing is known, such as before any provider is set
 * up, the model is typed.
 */
export function ModelSelect({
  id,
  name,
  defaultValue,
  empty,
  project,
  withAliases = true,
  className = "h-9 w-full rounded-md border bg-card px-2 text-sm",
  ...rest
}: {
  id: string;
  name: string;
  defaultValue: string;
  /** What choosing nothing means, such as "the project's default". */
  empty: string;
  /** The project it is for, whose own models and groups count. */
  project?: string;
  /** Whether an alias may be chosen; not where the model is taken as it is. */
  withAliases?: boolean;
  className?: string;
  "aria-describedby"?: string;
}) {
  const choices = useModelChoices(project);
  const { models } = choices;
  const aliases = withAliases ? choices.aliases : {};
  const known = models.length > 0 || Object.keys(aliases).length > 0;
  // Held here: the choices come in later than the field.
  const [value, setValue] = useState(defaultValue);
  if (!known) {
    return (
      <Input
        id={id}
        name={name}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={empty}
        autoComplete="off"
        maxLength={200}
        {...rest}
      />
    );
  }
  const byProvider = new Map<string, string[]>();
  for (const model of models) {
    const provider = providerOf(model);
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), model]);
  }
  const offered = defaultValue === "" || defaultValue in aliases || models.includes(defaultValue);
  const own = !offered && (
    <option value={defaultValue}>{defaultValue} (not among the allowed)</option>
  );
  return (
    <select
      id={id}
      name={name}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      className={className}
      {...rest}
    >
      <option value="">{empty}</option>
      {own}
      {Object.keys(aliases).length > 0 && (
        <optgroup label="Aliases">
          {Object.entries(aliases).map(([alias, model]) => (
            <option key={alias} value={alias}>
              {alias} ({model})
            </option>
          ))}
        </optgroup>
      )}
      {[...byProvider].map(([provider, list]) => (
        <optgroup key={provider} label={provider}>
          {list.map((model) => (
            <option key={model} value={model}>
              {model}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
