import type { SettingsView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { settingsQuery, storeSettings } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";
import { Textarea } from "./ui/textarea.js";

/** The risk settings as stored: each left out is the default, or the project's own. */
type Risk = {
  assess?: "rules" | "agent" | Record<string, unknown>;
  autoApprove?: "none" | "low" | "medium";
  autoMerge?: boolean;
  requireChecks?: boolean;
  mergeMethod?: "merge" | "squash" | "rebase";
  critical?: string[];
  labels?: Record<string, "medium" | "high">;
  harmless?: string[];
  maxLines?: number;
  approvers?: string[];
};

const APPROVE = {
  none: "Nothing: a person approves every change",
  low: "Changes of low risk",
  medium: "Changes of low and medium risk",
} as const;

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * The company's risk settings (`risk`): for every project whose factory.yaml
 * leaves a setting out. Critical paths and labels add to each project's own.
 */
export function RiskDefaults({
  view,
  onStored,
}: {
  view: SettingsView;
  onStored: (version: number) => void;
}) {
  const client = useQueryClient();
  const fixed = view.locked || view.sources.risk === "file";
  const set = view.settings.risk !== undefined;
  const risk = object(view.settings.risk) as Risk;
  const [on, setOn] = useState(set);
  const tri = (value: boolean | undefined) => (value === undefined ? "" : value ? "yes" : "no");
  const [values, setValues] = useState({
    assess: typeof risk.assess === "object" ? "settings" : (risk.assess ?? ""),
    autoApprove: risk.autoApprove ?? "",
    autoMerge: tri(risk.autoMerge),
    requireChecks: tri(risk.requireChecks),
    mergeMethod: risk.mergeMethod ?? "",
    maxLines: risk.maxLines === undefined ? "" : String(risk.maxLines),
    critical: (risk.critical ?? []).join("\n"),
    harmless: (risk.harmless ?? []).join("\n"),
    labels: Object.entries(risk.labels ?? {})
      .map(([label, level]) => `${label}: ${level}`)
      .join("\n"),
    approvers: (risk.approvers ?? []).join(", "),
  });
  const change = (key: keyof typeof values) => (value: string) =>
    setValues((all) => ({ ...all, [key]: value }));

  const save = useMutation({
    mutationFn: async () => {
      const current = await client.fetchQuery(settingsQuery);
      const next: Record<string, unknown> = { ...current.stored };
      if (!on) {
        delete next.risk;
        return storeSettings({
          base: current.version,
          settings: next,
          comment: "risk: projects without their own are not rated",
        });
      }
      // What the form does not show, such as the settings of a rating agent, stays.
      const own: Record<string, unknown> = { ...object(current.stored.risk) };
      const put = (key: keyof Risk, value: unknown) => {
        if (value === undefined) delete own[key];
        else own[key] = value;
      };
      if (values.assess !== "settings") put("assess", values.assess || undefined);
      put("autoApprove", values.autoApprove || undefined);
      const yes = (text: string) => (text === "" ? undefined : text === "yes");
      put("autoMerge", yes(values.autoMerge));
      put("requireChecks", yes(values.requireChecks));
      put("mergeMethod", values.mergeMethod || undefined);
      const max = values.maxLines.trim();
      if (max !== "" && !(Number.isInteger(Number(max)) && Number(max) >= 1)) {
        throw new Error("Changed lines: a whole number from 1");
      }
      put("maxLines", max === "" ? undefined : Number(max));
      const critical = lines(values.critical);
      put("critical", critical.length > 0 ? critical : undefined);
      const harmless = lines(values.harmless);
      put("harmless", harmless.length > 0 ? harmless : undefined);
      const labels: Record<string, string> = {};
      for (const line of lines(values.labels)) {
        const match = /^(.+?)\s*:\s*(medium|high)$/.exec(line);
        if (!match) throw new Error(`${line}: a label, a colon, then medium or high`);
        labels[match[1] as string] = match[2] as string;
      }
      put("labels", Object.keys(labels).length > 0 ? labels : undefined);
      const approvers = values.approvers
        .split(/[\s,]+/)
        .map((each) => each.trim())
        .filter((each) => each !== "");
      for (const approver of approvers) {
        if (!/^(role|group|user):\S+$/.test(approver)) {
          throw new Error(`${approver}: starts with role:, group: or user:`);
        }
      }
      put("approvers", approvers.length > 0 ? approvers : undefined);
      next.risk = own;
      return storeSettings({
        base: current.version,
        settings: next,
        comment: "risk: the company's settings",
      });
    },
    onSuccess: async (result) => {
      await client.invalidateQueries({ queryKey: settingsQuery.queryKey });
      onStored(result.version);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  const select = (
    key: "assess" | "autoApprove" | "autoMerge" | "requireChecks" | "mergeMethod",
    label: string,
    options: [string, string][],
  ) => (
    <div className="grid items-center gap-2 sm:grid-cols-[16rem_1fr]">
      <label htmlFor={`risk-${key}`} className="text-sm">
        {label}
      </label>
      <select
        id={`risk-${key}`}
        value={values[key]}
        disabled={fixed}
        onChange={(event) => change(key)(event.target.value)}
        className="h-9 rounded-md border bg-background px-2 text-sm"
      >
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
  const area = (
    key: "critical" | "harmless" | "labels",
    label: string,
    hint: string,
    placeholder: string,
  ) => (
    <div className="space-y-1">
      <label htmlFor={`risk-${key}`} className="block text-sm">
        {label}
      </label>
      <Textarea
        id={`risk-${key}`}
        rows={3}
        value={values[key]}
        disabled={fixed}
        placeholder={placeholder}
        aria-describedby={`risk-${key}-hint`}
        onChange={(event) => change(key)(event.target.value)}
        className="font-mono text-xs"
      />
      <p id={`risk-${key}-hint`} className="text-muted-foreground text-xs">
        {hint}
      </p>
    </div>
  );

  return (
    <section className="mb-6 max-w-4xl" aria-labelledby="risk">
      <h2 id="risk" className="mb-2 font-medium text-base">
        Risk
      </h2>
      <p className="mb-3 max-w-2xl text-muted-foreground text-sm">
        nightmill rates the risk of each change, and lets one through without a person only up to
        the risk allowed. These are the settings for every project, as far as its{" "}
        <code>factory.yaml</code> says nothing else under <code>risk</code>. Critical paths and
        labels add to a project's own; a project cannot take them away. The minimum gates under
        Policies still limit what any project allows.
      </p>
      {fixed && (
        <p className="mb-3 text-muted-foreground text-sm">
          {view.locked ? "The settings are locked." : "nightmill.yaml sets risk; change it there."}
        </p>
      )}
      <Card className="p-4">
        <form onSubmit={submit} className="space-y-3">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={on}
              disabled={fixed}
              onChange={(event) => setOn(event.target.checked)}
            />
            <span>
              Rate the changes of every project, also of those whose <code>factory.yaml</code> has
              no <code>risk</code>: their <code>auto</code> gates then wait for a review when a
              change is too risky.
            </span>
          </label>
          {on && (
            <>
              {select("assess", "Who rates the changes", [
                ["", "Fixed rules (default)"],
                ["rules", "Fixed rules: file names and size"],
                ["agent", "An agent that reads the change"],
                ...(values.assess === "settings"
                  ? ([["settings", "An agent, with settings from YAML"]] as [string, string][])
                  : []),
              ])}
              {select("autoApprove", "nightmill approves by itself", [
                ["", `${APPROVE.none} (default)`],
                ...Object.entries(APPROVE),
              ])}
              {select("autoMerge", "Merges by itself after the last gate", [
                ["", "No (default)"],
                ["yes", "Yes, once the checks pass"],
                ["no", "No"],
              ])}
              {select("requireChecks", "Merging by itself needs a check", [
                ["", "Yes (default)"],
                ["yes", "Yes, at least one passed check"],
                ["no", "No, also where there are none"],
              ])}
              {select("mergeMethod", "How it merges", [
                ["", "Merge commit (default)"],
                ["merge", "Merge commit"],
                ["squash", "Squash"],
                ["rebase", "Rebase"],
              ])}
              <div className="grid items-center gap-2 sm:grid-cols-[16rem_1fr]">
                <label htmlFor="risk-maxLines" className="text-sm">
                  Changed lines before medium risk
                </label>
                <Input
                  id="risk-maxLines"
                  type="number"
                  min={1}
                  className="w-32"
                  value={values.maxLines}
                  disabled={fixed}
                  placeholder="300"
                  onChange={(event) => change("maxLines")(event.target.value)}
                />
              </div>
              {area(
                "critical",
                "Critical paths",
                "Always of high risk, in every project. One pattern per line.",
                "src/payments/**",
              )}
              {area(
                "harmless",
                "Harmless paths",
                "Do not count, unless critical. One per line; empty: docs/** and **/*.md.",
                "docs/**",
              )}
              {area(
                "labels",
                "Ticket labels",
                "A ticket with the label makes its change at least this risky. One per line.",
                "security: high",
              )}
              <div className="space-y-1">
                <label htmlFor="risk-approvers" className="block text-sm">
                  Who decides about high risk
                </label>
                <Input
                  id="risk-approvers"
                  value={values.approvers}
                  disabled={fixed}
                  placeholder="role:security, user:ada@example.com"
                  onChange={(event) => change("approvers")(event.target.value)}
                />
                <p className="text-muted-foreground text-xs">
                  In place of the gate's approvers. Empty: the gate's.
                </p>
              </div>
            </>
          )}
          {!fixed && (
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Storing…" : "Store risk settings"}
            </Button>
          )}
          {save.isError && (
            <p role="alert" className="text-destructive text-sm">
              {save.error.message}
            </p>
          )}
        </form>
      </Card>
    </section>
  );
}
