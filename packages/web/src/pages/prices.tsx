import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  type ModelPriceView,
  type PricesView,
  pricesQuery,
  sessionQuery,
  setPrice,
} from "../lib/api.js";
import { formatCount } from "../lib/format.js";

type Used = PricesView["used"][number];

const SOURCES: Record<Used["source"], string> = {
  set: "yours",
  pattern: "yours, for",
  list: "list price",
  default: "default",
};

const MODEL = /^[^/\s]+\/\S+$/;
const usd = (value: number | undefined) =>
  value === undefined ? "–" : `$${value.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;

/** What models cost: the prices that count for the models in use, and the administrators' own. */
export function PricesPage() {
  const prices = useQuery(pricesQuery);
  const admin = useQuery(sessionQuery).data?.role === "admin";
  const [saved, setSaved] = useState<number>();
  const view = prices.data;
  const changeable = admin && view?.changeable === true;
  const estimated = view?.used.filter((used) => used.source === "default") ?? [];

  return (
    <>
      <PageHeader
        title="Prices"
        description="What models cost, in US dollars per million tokens, for costs and budgets. Set your own price where you pay less or more."
        docs="deployment.md#prices"
      />
      <p className="-mt-2 mb-6 max-w-3xl text-muted-foreground text-sm">
        nightmill knows the list prices of Anthropic's and OpenAI's models. Set prices for your own
        models too, or for all that begin alike with a pattern such as <code>ollama/*</code>. A
        model without any price counts at the default, which is kept high so that budgets stop in
        time.
      </p>
      {prices.isError && <Message error>Cannot read the prices: {prices.error.message}</Message>}
      {saved !== undefined && (
        <p role="status" className="mb-4 text-sm">
          Stored as version {saved} of the settings. nightmill restarts to apply it, in a few
          seconds.
        </p>
      )}
      {estimated.length > 0 && (
        <div
          role="alert"
          className="mb-4 max-w-4xl rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
        >
          <p className="font-medium">
            {estimated.length === 1 ? "A model has" : `${estimated.length} models have`} no known
            price
          </p>
          <p className="mt-1">
            {estimated.map((used) => used.model).join(", ")} count at the default of{" "}
            {usd(view?.default.input)} in and {usd(view?.default.output)} out per million tokens, so
            their costs are estimates.{" "}
            {changeable ? "Set their prices below." : "An administrator can set their prices."}
          </p>
        </div>
      )}
      {view && !view.changeable && (
        <p className="mb-4 text-sm">nightmill.yaml sets the prices: change them there.</p>
      )}
      {view && (
        <div className="max-w-4xl space-y-6">
          <InUse view={view} changeable={changeable} onSaved={setSaved} />
          <Default view={view} changeable={changeable} onSaved={setSaved} />
          <Own view={view} changeable={changeable} onSaved={setSaved} />
          <ListPrices view={view} />
        </div>
      )}
    </>
  );
}

function InUse({
  view,
  changeable,
  onSaved,
}: {
  view: PricesView;
  changeable: boolean;
  onSaved: (version: number) => void;
}) {
  const [editing, setEditing] = useState<string>();
  return (
    <Card className="p-4">
      <h2 id="prices-in-use" className="font-medium">
        Models in use
      </h2>
      <p className="mb-2 text-muted-foreground text-sm">
        Those the projects name, and those runs used in the last 90 days.
      </p>
      {view.used.length === 0 ? (
        <p className="text-sm">No project uses a model yet.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 font-normal">Model</th>
                <th className="py-1 font-normal">Projects</th>
                <th className="py-1 text-right font-normal">Runs</th>
                <th className="py-1 text-right font-normal">In</th>
                <th className="py-1 text-right font-normal">Out</th>
                <th className="py-1 text-right font-normal">Cache read</th>
                <th className="py-1 pl-3 font-normal">Price</th>
              </tr>
            </thead>
            <tbody>
              {view.used.map((used) => (
                <UsedRow
                  key={used.model}
                  used={used}
                  changeable={changeable}
                  editing={editing === used.model}
                  onEdit={() => setEditing(editing === used.model ? undefined : used.model)}
                  onSaved={(version) => {
                    setEditing(undefined);
                    onSaved(version);
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function UsedRow({
  used,
  changeable,
  editing,
  onEdit,
  onSaved,
}: {
  used: Used;
  changeable: boolean;
  editing: boolean;
  onEdit: () => void;
  onSaved: (version: number) => void;
}) {
  const estimate = used.source === "default";
  return (
    <>
      <tr className="border-t align-top">
        <td className="py-1.5 font-mono text-xs">{used.model}</td>
        <td className="py-1.5">{used.projects.join(", ") || "–"}</td>
        <td className="py-1.5 text-right">{formatCount(used.runs)}</td>
        <td className="py-1.5 text-right">{usd(used.price.input)}</td>
        <td className="py-1.5 text-right">{usd(used.price.output)}</td>
        <td className="py-1.5 text-right">{usd(used.price.cacheRead ?? used.price.input)}</td>
        <td className="py-1.5 pl-3">
          <span className="flex flex-wrap items-center gap-2">
            <Badge
              tone={estimate ? "warning" : "neutral"}
              title={used.source === "list" ? used.from : undefined}
            >
              {estimate ? "default: an estimate" : SOURCES[used.source]}
              {used.source === "pattern" && ` ${used.from}`}
            </Badge>
            {changeable && (
              <Button
                variant="outline"
                className="h-7"
                aria-label={`Set the price of ${used.model}`}
                onClick={onEdit}
              >
                {used.source === "set" ? "Change" : "Set"}
              </Button>
            )}
          </span>
        </td>
      </tr>
      {editing && (
        <tr>
          <td colSpan={7} className="pb-3">
            <PriceForm model={used.model} value={used.price} onSaved={onSaved} />
          </td>
        </tr>
      )}
    </>
  );
}

function Default({
  view,
  changeable,
  onSaved,
}: {
  view: PricesView;
  changeable: boolean;
  onSaved: (version: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const own = Object.hasOwn(view.set, "*/*");
  return (
    <Card className="p-4">
      <h2 id="prices-default" className="font-medium">
        Default
      </h2>
      <p className="mb-2 text-sm">
        For models without any other price: {usd(view.default.input)} in, {usd(view.default.output)}{" "}
        out, {usd(view.default.cacheRead)} cache read per million tokens (
        {own ? "yours" : "nightmill's"}). Keep it at least as high as your most expensive model.
      </p>
      {changeable && !editing && (
        <Button variant="outline" onClick={() => setEditing(true)}>
          Change the default
        </Button>
      )}
      {editing && (
        <PriceForm
          model="*/*"
          value={view.default}
          onSaved={(version) => {
            setEditing(false);
            onSaved(version);
          }}
          removable={own}
          removeLabel="Use nightmill's default"
        />
      )}
    </Card>
  );
}

function Own({
  view,
  changeable,
  onSaved,
}: {
  view: PricesView;
  changeable: boolean;
  onSaved: (version: number) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string>();
  const own = Object.entries(view.set)
    .filter(([model]) => model !== "*/*")
    .sort(([a], [b]) => a.localeCompare(b));
  return (
    <Card className="p-4">
      <h2 id="prices-yours" className="font-medium">
        Your prices
      </h2>
      <p className="mb-2 text-muted-foreground text-sm">
        They come before list prices: for prices of your own agreement, and for your own models. A
        pattern such as <code>ollama/*</code> is for all models that begin so; the longest counts.
      </p>
      {own.length === 0 && <p className="mb-2 text-sm">None yet: list prices count.</p>}
      {own.length > 0 && (
        <ul className="mb-3 divide-y text-sm">
          {own.map(([model, price]) => (
            <li key={model} className="py-1.5">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-mono text-xs">{model}</span>
                <span>
                  {usd(price.input)} in, {usd(price.output)} out
                  {price.cacheRead !== undefined && `, ${usd(price.cacheRead)} cache read`}
                </span>
                {changeable && (
                  <Button
                    variant="outline"
                    className="h-7"
                    aria-label={`Change the price of ${model}`}
                    onClick={() => setEditing(editing === model ? undefined : model)}
                  >
                    Change
                  </Button>
                )}
              </div>
              {editing === model && (
                <PriceForm
                  model={model}
                  value={price}
                  removable
                  onSaved={(version) => {
                    setEditing(undefined);
                    onSaved(version);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {changeable && !adding && (
        <Button variant="outline" onClick={() => setAdding(true)}>
          Add a price…
        </Button>
      )}
      {adding && (
        <PriceForm
          onSaved={(version) => {
            setAdding(false);
            onSaved(version);
          }}
        />
      )}
    </Card>
  );
}

function ListPrices({ view }: { view: PricesView }) {
  return (
    <details className="rounded-md border bg-card p-4 text-sm">
      <summary className="cursor-pointer font-medium">List prices ({view.list.length})</summary>
      <p className="mt-2 text-muted-foreground">
        By the model's name, through whichever provider. Where they are from is on each; compare
        them with the providers' pages from time to time.
      </p>
      <div className="relative overflow-x-auto">
        <table className="mt-2 w-full">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="py-1 font-normal">Model</th>
              <th className="py-1 text-right font-normal">In</th>
              <th className="py-1 text-right font-normal">Out</th>
              <th className="py-1 text-right font-normal">Cache read</th>
              <th className="py-1 text-right font-normal">Cache write</th>
            </tr>
          </thead>
          <tbody>
            {view.list.map((listed) => (
              <tr key={listed.model} className="border-t" title={listed.source}>
                <td className="py-1 font-mono text-xs">{listed.model}</td>
                <td className="py-1 text-right">{usd(listed.input)}</td>
                <td className="py-1 text-right">{usd(listed.output)}</td>
                <td className="py-1 text-right">{usd(listed.cacheRead)}</td>
                <td className="py-1 text-right">{usd(listed.cacheWrite)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const FIELDS = [
  ["input", "Input", true],
  ["output", "Output", true],
  ["cacheRead", "Cache read", false],
  ["cacheWrite", "Cache write", false],
  ["cacheWriteLong", "Cache write, 1 hour", false],
] as const;

/** A price for a model, a pattern, or `*\/*`; without `model`, the model is asked for too. */
function PriceForm({
  model,
  value,
  removable = false,
  removeLabel = "Use the list price",
  onSaved,
}: {
  model?: string;
  value?: ModelPriceView;
  removable?: boolean;
  removeLabel?: string;
  onSaved: (version: number) => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(model ?? "");
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      FIELDS.map(([key]) => [key, value?.[key] === undefined ? "" : String(value[key])]),
    ),
  );
  const [problem, setProblem] = useState<string>();
  const save = useMutation({
    mutationFn: (price: ModelPriceView | null) => setPrice(name.trim(), price),
    onSuccess: async ({ version }) => {
      await client.invalidateQueries({ queryKey: ["prices"] });
      onSaved(version);
    },
  });
  const id = `price-${(model ?? "new").replace(/[^a-z0-9]/gi, "-")}`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!MODEL.test(name.trim())) {
      setProblem("Name it as <provider>/<model>, <provider>/* or */*.");
      return;
    }
    const price: Record<string, number> = {};
    for (const [key, label, required] of FIELDS) {
      const text = (fields[key] ?? "").trim();
      if (text === "" && !required) continue;
      const number = Number(text);
      if (text === "" || !Number.isFinite(number) || number < 0) {
        setProblem(`${label}: give a price of 0 or more.`);
        return;
      }
      price[key] = number;
    }
    setProblem(undefined);
    save.mutate(price as unknown as ModelPriceView);
  };

  return (
    <form onSubmit={submit} className="mt-2 space-y-2 rounded-md border p-3">
      {model === undefined && (
        <label htmlFor={`${id}-model`} className="block text-sm">
          Model
          <Input
            id={`${id}-model`}
            value={name}
            onChange={({ target }) => setName(target.value)}
            placeholder="ollama/* or openai/gpt-x"
            className="mt-1 font-mono"
          />
        </label>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {FIELDS.map(([key, label, required]) => (
          <label key={key} htmlFor={`${id}-${key}`} className="text-sm">
            {label}
            {!required && <span className="text-muted-foreground"> (optional)</span>}
            <Input
              id={`${id}-${key}`}
              inputMode="decimal"
              value={fields[key] ?? ""}
              onChange={({ target }) => setFields({ ...fields, [key]: target.value })}
              className="mt-1"
            />
          </label>
        ))}
      </div>
      <p className="text-muted-foreground text-xs">
        US dollars per million tokens. Without cache prices, the input price counts for them.
      </p>
      {(problem ?? save.error?.message) && (
        <p role="alert" className="text-destructive text-sm">
          {problem ?? save.error?.message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          Save the price
        </Button>
        {removable && (
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            {removeLabel}
          </Button>
        )}
      </div>
    </form>
  );
}
