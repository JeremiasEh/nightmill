import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { complianceQuery, endException, type PoliciesView, setException } from "../lib/api.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

/** Projects let off one of the policies' rules, each until a day; administrators add and end them. */
export function ExceptionsSection({
  exceptions,
  projects,
  changeable,
}: {
  exceptions: PoliciesView["exceptions"];
  projects: string[];
  changeable: boolean;
}) {
  const client = useQueryClient();
  const changed = () => {
    client.invalidateQueries({ queryKey: ["policies"] });
    client.invalidateQueries({ queryKey: ["compliance"] });
  };
  const add = useMutation({ mutationFn: setException, onSuccess: changed });
  const end = useMutation({ mutationFn: endException, onSuccess: changed });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    add.mutate(
      {
        project: text("project"),
        rule: text("rule"),
        reason: text("reason"),
        owner: text("owner"),
        expires: text("expires"),
      },
      { onSuccess: () => (event.target as HTMLFormElement).reset() },
    );
  };
  return (
    <section className="mb-8" aria-labelledby="exceptions-title">
      <h2 id="exceptions-title" className="font-semibold text-lg">
        Exceptions
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        A project let off one rule: a required principle or skill (
        <code>principle:&lt;name&gt;</code>, <code>skill:&lt;name&gt;</code>), a built-in stage (
        <code>stage:&lt;name&gt;</code>), a required check (<code>check:&lt;name&gt;</code>), a
        network profile it may use besides the allowed ones (<code>network:&lt;profile&gt;</code>),
        or the minimum&apos;s <code>gate</code>, <code>autoApprove</code> or <code>autoMerge</code>.
        Each has a reason, an owner and its last day; after it, the rule counts again by itself.
      </p>
      <Card className="p-4 text-sm">
        {exceptions.length === 0 ? (
          <p>No project is let off a rule.</p>
        ) : (
          <ul className="space-y-2">
            {exceptions.map((exception) => (
              <li
                key={`${exception.project} ${exception.rule}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1"
              >
                <span>
                  <strong>{exception.project}</strong>: <code>{exception.rule}</code> until{" "}
                  {exception.expires} ({exception.owner}): {exception.reason}
                </span>
                {!exception.active && <Badge>ended</Badge>}
                {changeable && (
                  <Button
                    variant="outline"
                    className="h-7 px-2"
                    disabled={end.isPending}
                    onClick={() => end.mutate(exception)}
                  >
                    {exception.active ? "End it now" : "Remove"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {changeable && (
          <form onSubmit={submit} className="mt-4 grid max-w-2xl gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="exception-project" className="block">
                Project
              </label>
              <select
                id="exception-project"
                name="project"
                required
                className="block h-9 w-full rounded-md border bg-background px-2"
              >
                {projects.map((slug) => (
                  <option key={slug}>{slug}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="exception-rule" className="block">
                Rule
              </label>
              <Input id="exception-rule" name="rule" required placeholder="stage:security-review" />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label htmlFor="exception-reason" className="block">
                Reason
              </label>
              <Input id="exception-reason" name="reason" required maxLength={500} />
            </div>
            <div className="space-y-1">
              <label htmlFor="exception-owner" className="block">
                Owner
              </label>
              <Input
                id="exception-owner"
                name="owner"
                required
                maxLength={200}
                placeholder="who answers for it"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="exception-expires" className="block">
                Last day
              </label>
              <Input id="exception-expires" name="expires" type="date" required />
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" disabled={add.isPending}>
                Add the exception
              </Button>
            </div>
          </form>
        )}
        {(add.isError || end.isError) && (
          <p role="alert" className="mt-2 text-destructive">
            {(add.error ?? end.error)?.message}
          </p>
        )}
      </Card>
    </section>
  );
}

/** Each project against the policies' rules: whether its factory.yaml meets them, and its exceptions. */
export function ComplianceSection() {
  const projects = useQuery(complianceQuery).data?.projects;
  if (projects === undefined) return null;
  return (
    <section className="mb-8" aria-labelledby="compliance-title">
      <h2 id="compliance-title" className="font-semibold text-lg">
        Compliance
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Each project&apos;s <code>factory.yaml</code> against these rules, read again now.
      </p>
      <Card className="p-0">
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="p-2 font-normal">Project</th>
              <th className="p-2 font-normal">Rules</th>
              <th className="p-2 font-normal">Exceptions</th>
            </tr>
          </thead>
          <tbody>
            {projects.map(({ project, groups, problem, notes, exceptions }) => (
              <tr key={project} className="border-t align-top">
                <td className="p-2">
                  <strong>{project}</strong>
                  {groups.length > 0 && (
                    <div className="text-muted-foreground">{groups.join(", ")}</div>
                  )}
                </td>
                <td className="p-2">
                  {problem === null ? (
                    <Badge tone="success">meets them</Badge>
                  ) : (
                    <>
                      <Badge tone="destructive">does not meet them</Badge>
                      <div className="mt-1 break-words">{problem}</div>
                    </>
                  )}
                  {notes.length > 0 && (
                    <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                      {notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  )}
                </td>
                <td className="p-2">
                  {exceptions.filter(({ active }) => active).length === 0
                    ? "none"
                    : exceptions
                        .filter(({ active }) => active)
                        .map(({ rule, expires }) => (
                          <div key={rule}>
                            <code>{rule}</code> until {expires}
                          </div>
                        ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
