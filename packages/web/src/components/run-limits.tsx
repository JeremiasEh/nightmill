import type { SettingsView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { settingsQuery, storeSettings } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

/** A number field of a section, with its default and how the form shows it. */
interface Field {
  key: string;
  label: string;
  fallback: number;
  min: number;
  max?: number;
  step?: number;
  /** Shown in this unit, stored in the setting's: minutes for seconds. */
  factor?: number;
  hint?: string;
}

const RUN: Field[] = [
  { key: "cpus", label: "CPUs per run", fallback: 2, min: 0.25, max: 64, step: 0.25 },
  { key: "memoryMb", label: "Memory per run, in MB", fallback: 4096, min: 256, step: 256 },
  {
    key: "pids",
    label: "Processes per run",
    fallback: 512,
    min: 64,
    hint: "Keeps a fork bomb inside its run.",
  },
  {
    key: "timeoutSeconds",
    label: "Time limit of a run, in minutes",
    fallback: 3600,
    min: 1,
    max: 180,
    factor: 60,
    hint: "At most three hours.",
  },
];

const ORCHESTRATOR: Field[] = [
  {
    key: "maxAttempts",
    label: "Runs per round before a ticket is blocked",
    fallback: 2,
    min: 1,
    max: 20,
  },
  {
    key: "maxReworkRounds",
    label: "Times a review may send a stage back",
    fallback: 3,
    min: 0,
    max: 50,
  },
  {
    key: "maxTestRounds",
    label: "Times failed tests may send the work back",
    fallback: 2,
    min: 0,
    max: 50,
  },
  {
    key: "maxConflictRounds",
    label: "Times a stage may run again to resolve merge conflicts",
    fallback: 2,
    min: 0,
    max: 50,
    hint: "0: a person resolves them.",
  },
  {
    key: "maxQuestionRounds",
    label: "Times an agent may ask before it decides alone",
    fallback: 3,
    min: 0,
    max: 50,
  },
];

type Section = "run" | "orchestrator" | "updates";
const object = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/**
 * For administrators: the limits of each run, how often nightmill tries before
 * a person steps in, and whether it looks for new releases. Each section is
 * changed here unless nightmill.yaml sets it.
 */
export function RunLimits({
  view,
  onStored,
}: {
  view: SettingsView;
  onStored: (v: number) => void;
}) {
  const docs = useDocs();
  const client = useQueryClient();
  const effective = (section: Section) => object(view.settings[section]);
  const stored = (section: Section) => object(view.stored[section]);
  const fixed = (section: Section) => view.locked || view.sources[section] === "file";
  const shown = (section: Section, field: Field) => {
    const value = stored(section)[field.key];
    return typeof value === "number" ? String(value / (field.factor ?? 1)) : "";
  };
  const [values, setValues] = useState<Record<string, string>>(() => ({
    ...Object.fromEntries(RUN.map((field) => [`run.${field.key}`, shown("run", field)])),
    ...Object.fromEntries(
      ORCHESTRATOR.map((field) => [`orchestrator.${field.key}`, shown("orchestrator", field)]),
    ),
  }));
  const [check, setCheck] = useState(effective("updates").check !== false);

  const save = useMutation({
    mutationFn: async () => {
      const current = await client.fetchQuery(settingsQuery);
      const next: Record<string, unknown> = { ...current.stored };
      const section = (name: "run" | "orchestrator", fields: Field[]) => {
        if (fixed(name)) return;
        const own = { ...object(current.stored[name]) };
        for (const field of fields) {
          const text = values[`${name}.${field.key}`]?.trim() ?? "";
          if (text === "") {
            delete own[field.key];
            continue;
          }
          const number = Number(text);
          if (!Number.isFinite(number) || number < field.min || number > (field.max ?? Infinity)) {
            throw new Error(
              `${field.label}: from ${field.min}${field.max ? ` to ${field.max}` : ""}`,
            );
          }
          own[field.key] = field.key === "cpus" ? number : Math.round(number * (field.factor ?? 1));
        }
        if (Object.keys(own).length === 0) delete next[name];
        else next[name] = own;
      };
      section("run", RUN);
      section("orchestrator", ORCHESTRATOR);
      if (!fixed("updates")) {
        if (check) delete next.updates;
        else next.updates = { ...object(current.stored.updates), check: false };
      }
      return storeSettings({
        base: current.version,
        settings: next,
        comment: "runs, rounds and updates",
      });
    },
    onSuccess: ({ version }) => {
      onStored(version);
      return client.invalidateQueries({ queryKey: settingsQuery.queryKey });
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  const numbers = (name: "run" | "orchestrator", fields: Field[]) =>
    fields.map((field) => {
      const id = `${name}-${field.key}`;
      const counted = effective(name)[field.key];
      const fallback =
        (typeof counted === "number" ? counted : field.fallback) / (field.factor ?? 1);
      return (
        <div key={field.key} className="space-y-1">
          <label htmlFor={id} className="block">
            {field.label}
          </label>
          <Input
            id={id}
            type="number"
            className="w-32"
            min={field.min}
            max={field.max}
            step={field.step ?? 1}
            disabled={fixed(name)}
            placeholder={String(fallback)}
            value={values[`${name}.${field.key}`] ?? ""}
            onChange={(event) =>
              setValues((all) => ({ ...all, [`${name}.${field.key}`]: event.target.value }))
            }
            aria-describedby={field.hint ? `${id}-hint` : undefined}
          />
          {field.hint && (
            <p id={`${id}-hint`} className="text-muted-foreground text-xs">
              {field.hint}
            </p>
          )}
        </div>
      );
    });
  const isolation = String(effective("run").isolation ?? "gvisor");

  return (
    <section className="mb-6 max-w-4xl" aria-labelledby="runs">
      <h2 id="runs" className="mb-2 font-medium text-base">
        Runs and rounds
      </h2>
      <Card className="p-4 text-sm">
        <form onSubmit={submit} className="space-y-4">
          <p className="text-muted-foreground">
            Empty fields keep the default, shown in grey.{" "}
            <a
              href={docs("deployment.md#nightmillyaml")}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              More about them
            </a>
            .
          </p>
          <Group title="Each run" fixed={fixed("run")}>
            <p className="text-muted-foreground sm:col-span-2">
              Isolated with {isolation === "gvisor" ? "gVisor" : isolation}: that belongs to the
              host, so only nightmill.yaml sets it.
            </p>
            {numbers("run", RUN)}
          </Group>
          <Group title="Before a person steps in" fixed={fixed("orchestrator")}>
            {numbers("orchestrator", ORCHESTRATOR)}
          </Group>
          <Group title="Updates" fixed={fixed("updates")}>
            <label className="inline-flex items-center gap-2 sm:col-span-2">
              <input
                type="checkbox"
                checked={check}
                disabled={fixed("updates")}
                onChange={(event) => setCheck(event.target.checked)}
              />
              Look for new releases twice a day and tell administrators
            </label>
          </Group>
          {save.isError && (
            <p role="alert" className="text-destructive">
              {save.error.message}
            </p>
          )}
          {!view.locked && (
            <Button type="submit" disabled={save.isPending}>
              Store limits
            </Button>
          )}
        </form>
      </Card>
    </section>
  );
}

function Group({ title, fixed, children }: { title: string; fixed: boolean; children: ReactNode }) {
  return (
    <fieldset className="grid gap-3 sm:grid-cols-2">
      <legend className="mb-2 font-medium">
        {title}
        {fixed && (
          <span className="font-normal text-muted-foreground"> (nightmill.yaml sets it)</span>
        )}
      </legend>
      {children}
    </fieldset>
  );
}
