import { useMutation, useQuery } from "@tanstack/react-query";
import { notificationsQuery, testNotification } from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";

const KINDS = { slack: "Slack", teams: "Microsoft Teams", webhook: "Webhook" } as const;
const EVENTS = {
  gate: "gates",
  question: "questions",
  blocked: "blocked tickets",
  budget: "budgets",
  autonomy: "tightened autonomy",
} as const;

/** For administrators: where nightmill tells that a ticket waits for a person, and a test message. */
export function Notifications() {
  const channels = useQuery(notificationsQuery).data?.channels;
  const test = useMutation({ mutationFn: testNotification });
  if (channels === undefined) return null;
  return (
    <section className="mb-6 max-w-4xl" aria-labelledby="notifications">
      <h2 id="notifications" className="mb-2 font-medium text-base">
        Notifications
      </h2>
      <Card className="p-4 text-sm">
        <p className="mb-3 text-muted-foreground">
          Messages to Slack, Microsoft Teams or a webhook when a ticket waits for a person: at a
          gate, with a question, or blocked. Add one under <code>notifications</code> in the
          settings below, and its address as the secret <code>notifications_&lt;name&gt;</code>.
        </p>
        {channels.length === 0 ? (
          <p>No channel is set up.</p>
        ) : (
          <ul className="space-y-2">
            {channels.map((channel) => (
              <li key={channel.name} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  <strong>{channel.name}</strong>: {KINDS[channel.kind]}, for{" "}
                  {channel.events.map((event) => EVENTS[event]).join(", ")}
                  {channel.projects.length > 0 && ` of ${channel.projects.join(", ")}`}
                </span>
                <Button
                  variant="outline"
                  className="h-7 px-2"
                  disabled={test.isPending}
                  onClick={() => test.mutate(channel.name)}
                >
                  Send a test message
                </Button>
              </li>
            ))}
          </ul>
        )}
        {test.isError && (
          <p role="alert" className="mt-2 text-destructive">
            {test.error.message}
          </p>
        )}
        {test.isSuccess && (
          <p role="status" className="mt-2">
            Sent to {test.variables}.
          </p>
        )}
      </Card>
    </section>
  );
}
