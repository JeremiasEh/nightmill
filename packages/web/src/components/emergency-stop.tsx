import type { StopView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { liftStop, projectsQuery, setStop, stopsQuery } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

function where({ scope, name }: Pick<StopView, "scope" | "name">): string {
  if (scope === "instance") return "All runs are stopped";
  return scope === "group"
    ? `The runs of the project group ${name} are stopped`
    : `The runs of ${name} are stopped`;
}

/** On every page while an emergency stop is set: what is stopped, why, and by whom. */
export function StopBanner({ admin }: { admin: boolean }) {
  const stops = useQuery(stopsQuery).data?.stops ?? [];
  const client = useQueryClient();
  const lift = useMutation({
    mutationFn: liftStop,
    onSuccess: () => client.invalidateQueries({ queryKey: ["stops"] }),
  });
  if (stops.length === 0) return null;
  return (
    <div
      role="alert"
      className="mb-4 space-y-1 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm"
    >
      {stops.map((stop) => (
        <div key={`${stop.scope} ${stop.name}`} className="flex flex-wrap items-center gap-x-3">
          <span>
            <strong>{where(stop)}</strong>: {stop.reason} ({stop.by}). Their tickets wait, and go on
            once they are resumed.
          </span>
          {admin && (
            <Button
              variant="outline"
              className="h-7 px-2"
              disabled={lift.isPending}
              onClick={() => lift.mutate(stop)}
            >
              Resume
            </Button>
          )}
        </div>
      ))}
      {lift.isError && <p className="text-destructive">{lift.error.message}</p>}
    </div>
  );
}

/** For administrators: stops all runs of the instance, a project group or a project. */
export function EmergencyStop() {
  const client = useQueryClient();
  const projects = useQuery(projectsQuery).data?.projects ?? [];
  const [scope, setScope] = useState<StopView["scope"]>("instance");
  const stop = useMutation({
    mutationFn: setStop,
    onSuccess: () => client.invalidateQueries({ queryKey: ["stops"] }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    const reason = String(data.get("reason") ?? "").trim();
    stop.mutate({ scope, ...(scope === "instance" ? {} : { name }), reason });
  };
  return (
    <section className="mb-6 max-w-4xl" aria-labelledby="emergency-stop">
      <h2 id="emergency-stop" className="mb-2 font-medium text-base">
        Emergency stop
      </h2>
      <Card className="p-4">
        <p className="mb-3 text-muted-foreground text-sm">
          Stops what runs now and holds every run to come, until you resume. Tickets wait where they
          are and go on afterwards; nothing is lost. In the audit log.
        </p>
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <label className="text-sm">
            <span className="mb-1 block">What</span>
            <select
              aria-label="What to stop"
              value={scope}
              onChange={(event) => setScope(event.target.value as StopView["scope"])}
              className="h-9 rounded-md border bg-background px-2 text-sm"
            >
              <option value="instance">All runs</option>
              <option value="group">A project group</option>
              <option value="project">A project</option>
            </select>
          </label>
          {scope !== "instance" && (
            <label htmlFor="emergency-name" className="text-sm">
              <span className="mb-1 block">{scope === "group" ? "Project group" : "Project"}</span>
              <Input
                id="emergency-name"
                name="name"
                required
                className="w-48"
                list={scope === "project" ? "emergency-projects" : undefined}
                autoComplete="off"
              />
              <datalist id="emergency-projects">
                {projects.map(({ slug }) => (
                  <option key={slug} value={slug} />
                ))}
              </datalist>
            </label>
          )}
          <label htmlFor="emergency-reason" className="min-w-64 flex-1 text-sm">
            <span className="mb-1 block">Why</span>
            <Input
              id="emergency-reason"
              name="reason"
              required
              maxLength={500}
              placeholder="An agent pushes secrets"
            />
          </label>
          <Button type="submit" variant="destructive" disabled={stop.isPending}>
            {stop.isPending ? "Stopping…" : "Stop runs"}
          </Button>
        </form>
        {stop.isError && (
          <p role="alert" className="mt-2 text-destructive text-sm">
            {stop.error.message}
          </p>
        )}
        {stop.isSuccess && (
          <p role="status" className="mt-2 text-sm">
            Stopped: {stop.data.stopped} running run{stop.data.stopped === 1 ? "" : "s"} stopped.
          </p>
        )}
      </Card>
    </section>
  );
}
