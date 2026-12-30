import type { CostRulesView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { setPoliciesCosts, setProjectCosts } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

type Key = "ticketUsd" | "unusual";

const describe = {
  ticketUsd: (value: number) => `$${value} a ticket`,
  unusual: (value: number) => `at ${value} times the usual`,
};
const NONE = { ticketUsd: "no ticket limit", unusual: "no alert for unusual costs" };

/** One rule as a person reads it, with where it comes from when it is not set here. */
export function describeCostRule(
  key: Key,
  value: number | null | undefined,
  inherited: { value: number | null; from: string } | undefined,
): string {
  if (value === null) return NONE[key];
  if (value !== undefined) return describe[key](value);
  if (inherited === undefined)
    return `${key === "ticketUsd" ? "ticket limit" : "unusual costs"} as its groups' and the policies'`;
  const text = inherited.value === null ? NONE[key] : describe[key](inherited.value);
  return `${text} (${inherited.from})`;
}

function RuleField({
  name,
  label,
  value,
  min,
  step,
  unit,
}: {
  name: Key;
  label: string;
  value: number | null | undefined;
  min: number;
  step: number;
  unit: string;
}) {
  const [mode, setMode] = useState(value === undefined ? "above" : value === null ? "none" : "set");
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm">{label}</legend>
      <div className="flex items-center gap-2">
        <select
          aria-label={`${label}: how`}
          name={`${name}-mode`}
          value={mode}
          onChange={({ target }) => setMode(target.value)}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="above">As the level above</option>
          <option value="none">None</option>
          <option value="set">{unit}</option>
        </select>
        {mode === "set" && (
          <Input
            aria-label={label}
            name={name}
            type="number"
            min={min}
            step={step}
            required
            defaultValue={value ?? ""}
            className="w-28"
          />
        )}
      </div>
    </fieldset>
  );
}

function readRules(form: FormData): CostRulesView {
  const rule = (key: Key) => {
    const mode = form.get(`${key}-mode`);
    if (mode === "none") return { [key]: null };
    if (mode === "set") return { [key]: Number(form.get(key)) };
    return {};
  };
  return { ...rule("ticketUsd"), ...rule("unusual") };
}

/**
 * What a ticket may cost before a person has to let it go on, and when costs
 * are unusual enough to tell the channels for budgets: for all projects, a
 * group, or one project.
 */
export function CostRulesSection({
  costs,
  inherited,
  changeable,
  group,
  project,
  title = "Costs of a ticket",
}: {
  costs: CostRulesView;
  /** What applies where this level sets nothing; undefined: it depends on the project's groups. */
  inherited: Record<Key, { value: number | null; from: string }> | undefined;
  changeable: boolean;
  group?: string | undefined;
  /** A project's own rules instead of the policies'. */
  project?: string | undefined;
  title?: string;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (value: CostRulesView) =>
      project === undefined ? setPoliciesCosts(value, group) : setProjectCosts(project, value),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate(readRules(new FormData(event.currentTarget)));
  };
  const id = `costs-${project ?? group ?? "all"}`;
  return (
    <section className="mb-8" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="font-semibold text-lg">
        {title}
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        A ticket that has cost this much since a person last looked at it (decided, answered or
        tried again) waits for a person, who lets it go on by trying again. A ticket, or a project's
        day, that costs this many times the usual tells the notification channels for budgets. A
        project's own rules come first, then the strictest of its groups', then those of all
        projects.
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="flex flex-wrap items-end gap-6">
            <RuleField
              name="ticketUsd"
              label="Limit per ticket"
              value={costs.ticketUsd}
              min={0.01}
              step={0.01}
              unit="US dollars"
            />
            <RuleField
              name="unusual"
              label="Unusual costs"
              value={costs.unusual}
              min={1.5}
              step={0.5}
              unit="Times the usual"
            />
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
            {save.isError && (
              <p role="alert" className="w-full text-destructive text-sm">
                {save.error.message}
              </p>
            )}
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          <span>
            {describeCostRule("ticketUsd", costs.ticketUsd, inherited?.ticketUsd)};{" "}
            {describeCostRule("unusual", costs.unusual, inherited?.unusual)}
          </span>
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
