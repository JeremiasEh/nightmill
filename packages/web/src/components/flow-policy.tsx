import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { type PoliciesView, removeFlowPolicy, setFlowPolicy } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Textarea } from "./ui/textarea.js";

type FlowPolicy = NonNullable<PoliciesView["flowPolicy"]>;
type Mode = FlowPolicy["mode"];

const MODES: { mode: Mode; title: string; text: string }[] = [
  {
    mode: "open",
    title: "Open",
    text: "Projects take any flow, and may write stages of their own.",
  },
  {
    mode: "choose",
    title: "Choose",
    text: "Projects choose among the flows offered here, for all tickets or by labels.",
  },
  {
    mode: "enforced",
    title: "Enforced",
    text: "Every ticket takes the flow set here, or another by its labels; projects name none.",
  },
];

/** `bug, defect -> nightmill://quick` per line, as the rules are written here. */
const rulesText = (rules: FlowPolicy["rules"]) =>
  rules.map(({ labels, flow }) => `${labels.join(", ")} -> ${flow}`).join("\n");

function parseRules(text: string): FlowPolicy["rules"] | string {
  const rules: FlowPolicy["rules"] = [];
  for (const line of text.split("\n").map((each) => each.trim())) {
    if (line === "") continue;
    const [labels, flow, ...more] = line.split("->").map((part) => part.trim());
    if (!labels || !flow || more.length > 0) {
      return `Write each rule as labels -> flow, such as bug, defect -> nightmill://quick: not ${line}`;
    }
    rules.push({
      labels: labels
        .split(",")
        .map((label) => label.trim())
        .filter(Boolean),
      flow,
    });
  }
  return rules;
}

/**
 * Which flows the projects of a scope may take: any, those offered, or the
 * one set here. A group's replaces the company's for its projects.
 */
export function FlowPolicySection({
  policy,
  flows,
  group,
  changeable,
}: {
  policy: FlowPolicy | null;
  /** The flows there are to offer, as projects name them. */
  flows: { ref: string; title: string }[];
  group: string | undefined;
  changeable: boolean;
}) {
  const client = useQueryClient();
  const [mode, setMode] = useState<Mode>(policy?.mode ?? "open");
  const [problem, setProblem] = useState<string>();
  const done = () => client.invalidateQueries({ queryKey: ["policies"] });
  const save = useMutation({
    mutationFn: (value: Parameters<typeof setFlowPolicy>[0]) => setFlowPolicy(value, group),
    onSuccess: done,
  });
  const remove = useMutation({ mutationFn: () => removeFlowPolicy(group), onSuccess: done });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(undefined);
    const data = new FormData(event.currentTarget);
    if (mode === "open") return save.mutate({ mode });
    if (mode === "choose") {
      const offer = data.getAll("offer").map(String);
      if (offer.length === 0) return setProblem("Offer at least one flow.");
      return save.mutate({ mode, offer });
    }
    const rules = parseRules(String(data.get("rules") ?? ""));
    if (typeof rules === "string") return setProblem(rules);
    save.mutate({ mode, flow: String(data.get("flow") ?? ""), rules });
  };
  const error = problem ?? save.error?.message ?? remove.error?.message;
  return (
    <Card className="mb-4 p-4">
      <h3 id="flow-policy-title" className="font-medium">
        Which flows projects may take
      </h3>
      <p className="mt-1 max-w-2xl text-muted-foreground text-sm">
        {group
          ? policy
            ? `For the projects in ${group}, in place of the policy for all projects.`
            : `The projects in ${group} follow the policy for all projects; set one to replace it.`
          : "For all projects, unless their group sets its own."}{" "}
        An exception with the rule <code>flow</code> lets a project off it.
      </p>
      <form onSubmit={submit} className="mt-3 space-y-3">
        <fieldset disabled={!changeable} className="space-y-1">
          <legend className="sr-only">Mode</legend>
          {MODES.map((each) => (
            <label key={each.mode} className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                value={each.mode}
                checked={mode === each.mode}
                onChange={() => setMode(each.mode)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{each.title}</span>
                <span className="block text-muted-foreground">{each.text}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {mode === "choose" && (
          <fieldset disabled={!changeable} className="space-y-1">
            <legend className="mb-1 text-sm">Offered</legend>
            {flows.map(({ ref, title }) => (
              <label key={ref} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="offer"
                  value={ref}
                  defaultChecked={policy?.offer.includes(ref) ?? false}
                />
                <code>{ref}</code> <span className="text-muted-foreground">{title}</span>
              </label>
            ))}
          </fieldset>
        )}
        {mode === "enforced" && (
          <>
            <div className="space-y-1">
              <label htmlFor="flow-policy-flow" className="block text-sm">
                The flow of every ticket
              </label>
              <select
                id="flow-policy-flow"
                name="flow"
                disabled={!changeable}
                defaultValue={policy?.flow ?? flows[0]?.ref}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                {flows.map(({ ref, title }) => (
                  <option key={ref} value={ref}>
                    {ref} ({title})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="flow-policy-rules" className="block text-sm">
                Other flows by labels, one per line: the first that fits counts
              </label>
              <Textarea
                id="flow-policy-rules"
                name="rules"
                rows={3}
                disabled={!changeable}
                className="font-mono"
                defaultValue={rulesText(policy?.rules ?? [])}
                placeholder="bug, defect -> nightmill://quick"
              />
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {changeable && (
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              Save the policy
            </Button>
            {group && policy && (
              <Button
                type="button"
                variant="outline"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
              >
                Follow the policy for all projects
              </Button>
            )}
          </div>
        )}
      </form>
    </Card>
  );
}
