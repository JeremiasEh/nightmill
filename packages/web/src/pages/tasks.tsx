import type { TaskView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { TicketStatus } from "../components/status.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { sessionQuery, startTask, tasksQuery } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { roleIn } from "../lib/roles.js";

export function TasksPage() {
  const { data, error } = useQuery(tasksQuery);
  return (
    <>
      <PageHeader
        title="Scheduled tasks"
        description="Work nightmill starts by itself on a schedule, such as updating dependencies every Monday."
        docs="tasks.md"
      />
      <p className="-mt-2 mb-6 max-w-3xl text-muted-foreground text-sm">
        They come from the <code>tasks</code> in each project's <code>factory.yaml</code>. A task
        does not start again while its last ticket is open.
      </p>
      {error && <Message error>Not up to date: {error.message}</Message>}
      {!data && !error && <Message>Loading…</Message>}
      {data?.tasks.length === 0 && <Message>No project has tasks.</Message>}
      <ul className="max-w-4xl space-y-3">
        {data?.tasks.map((task) => (
          <li key={`${task.project}/${task.name}`}>
            <Task task={task} />
          </li>
        ))}
      </ul>
    </>
  );
}

function Task({ task }: { task: TaskView }) {
  const { project, name, description, trigger, next, startable, busy, problem, last } = task;
  const admin = roleIn(useQuery(sessionQuery).data, project) === "admin";
  const navigate = useNavigate();
  const client = useQueryClient();
  const start = useMutation({
    mutationFn: () => startTask(task),
    onSuccess: ({ id }) => navigate({ to: "/tickets/$id", params: { id } }),
    onSettled: () => client.invalidateQueries(tasksQuery),
  });
  return (
    <Card className="flex flex-wrap items-start justify-between gap-3 p-4">
      <div className="min-w-0 space-y-1 text-sm">
        <h2 className="break-words font-medium text-base">{description ?? name}</h2>
        <p className="break-words text-muted-foreground">
          <span>{`${project}/${name}`}</span> · Starts on: {trigger}
        </p>
        {next && <p>Next: {formatDateTime(next)}</p>}
        {problem && (
          <p role="alert" className="break-words text-destructive">
            Cannot tell whether it is due: {problem}
          </p>
        )}
        {last && (
          <p className="flex flex-wrap items-center gap-2">
            Last:
            <Link
              to="/tickets/$id"
              params={{ id: last.id }}
              className="text-primary underline underline-offset-4"
            >
              {last.externalId}
            </Link>
            <TicketStatus ticket={{ status: last.status, phase: null }} />
          </p>
        )}
        {start.isError && (
          <p role="alert" className="text-destructive">
            {start.error.message}
          </p>
        )}
      </div>
      {startable && admin && (
        <Button
          variant="outline"
          onClick={() => start.mutate()}
          disabled={busy || start.isPending}
          title={busy ? "Its last ticket is still open" : undefined}
        >
          Start now
        </Button>
      )}
    </Card>
  );
}
