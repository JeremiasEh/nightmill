import type { AutonomyRulesView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { setPoliciesAutonomy } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

type Rate = "failureRate" | "reworkRate";
const RATES: Record<Rate, string> = {
  failureRate: "failed after the merge",
  reworkRate: "were sent back at a gate",
};

/** A rate as people read it: `0.2` is 20%, `null` never. */
const percent = (value: number | null | undefined) =>
  value === undefined ? undefined : value === null ? "never" : `${Math.round(value * 100)}%`;

/**
 * When nightmill tightens a project's autonomy by itself: for all projects, or
 * those of a group. A group can only make it stricter where several apply.
 */
export function AutonomySection({
  rules,
  defaults,
  group,
  changeable,
}: {
  rules: AutonomyRulesView;
  /** What counts where this level sets nothing: the policies' for a group, else the defaults. */
  defaults: { failureRate: number | null; reworkRate: number | null; window: number };
  group?: string | undefined;
  changeable: boolean;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  // `""`: as the level above; `"off"`: never at this level; else a percentage.
  const initial = (key: Rate) =>
    rules[key] === undefined
      ? ""
      : rules[key] === null
        ? "off"
        : String(Math.round((rules[key] ?? 0) * 100));
  const [values, setValues] = useState({
    failureRate: initial("failureRate"),
    reworkRate: initial("reworkRate"),
    window: rules.window === undefined ? "" : String(rules.window),
  });
  const above = group ? "as for all projects" : "the default";
  const save = useMutation({
    mutationFn: () => {
      const rate = (key: Rate) => {
        const text = values[key].trim();
        if (text === "") return undefined;
        if (text === "off") return null;
        const number = Number(text);
        if (!Number.isFinite(number) || number <= 0 || number > 100) {
          throw new Error(`${RATES[key]}: a percentage from 1 to 100`);
        }
        return number / 100;
      };
      const window = values.window.trim() === "" ? null : Number(values.window);
      const body = {
        ...(rate("failureRate") !== undefined && { failureRate: rate("failureRate") }),
        ...(rate("reworkRate") !== undefined && { reworkRate: rate("reworkRate") }),
        window,
      };
      return setPoliciesAutonomy(body, group);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      setEditing(false);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  const shown = (key: Rate) => percent(rules[key]) ?? `${percent(defaults[key])} (${above})`;
  const window = rules.window ?? `${defaults.window} (${above})`;

  return (
    <section className="mb-8" aria-labelledby="autonomy-title">
      <h2 id="autonomy-title" className="font-semibold text-lg">
        Autonomy
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        nightmill tightens a project's autonomy by itself, so that a person approves and merges
        again, when too many of {group ? `the projects in ${group}` : "a project"}'s last merged
        tickets failed after the merge or were sent back. It never loosens it: an administrator
        restores it on the Projects page.
        {group && " Where several groups set a rate, the strictest counts."}
      </p>
      {editing ? (
        <Card className="p-4">
          <form onSubmit={submit} className="space-y-3">
            {(Object.keys(RATES) as Rate[]).map((key) => (
              <div key={key} className="space-y-1">
                <label htmlFor={`autonomy-${key}`} className="block text-sm">
                  Tightened when more than this many percent {RATES[key]}
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id={`autonomy-${key}`}
                    className="w-24"
                    inputMode="numeric"
                    value={values[key] === "off" ? "" : values[key]}
                    disabled={values[key] === "off"}
                    placeholder={
                      defaults[key] === null ? "" : String(Math.round((defaults[key] ?? 0) * 100))
                    }
                    onChange={(event) =>
                      setValues((all) => ({ ...all, [key]: event.target.value }))
                    }
                  />
                  <label className="inline-flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={values[key] === "off"}
                      onChange={(event) =>
                        setValues((all) => ({ ...all, [key]: event.target.checked ? "off" : "" }))
                      }
                    />
                    never for this
                  </label>
                </div>
              </div>
            ))}
            <div className="space-y-1">
              <label htmlFor="autonomy-window" className="block text-sm">
                Of how many merged tickets
              </label>
              <Input
                id="autonomy-window"
                type="number"
                min={4}
                max={200}
                className="w-24"
                value={values.window}
                placeholder={String(defaults.window)}
                onChange={(event) => setValues((all) => ({ ...all, window: event.target.value }))}
              />
            </div>
            <p className="text-muted-foreground text-xs">Empty: {above}.</p>
            <div className="flex gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
            {save.isError && (
              <p role="alert" className="text-destructive text-sm">
                {save.error.message}
              </p>
            )}
          </form>
        </Card>
      ) : (
        <Card className="flex flex-wrap items-center gap-2 p-4 text-sm">
          <span>
            Failed after the merge: {shown("failureRate")}; sent back: {shown("reworkRate")}; of the
            last {window} merged tickets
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
