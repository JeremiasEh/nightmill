import type { AuditEventView } from "@nightmill/server/api";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { auditPage, sessionQuery, verifyAuditLog } from "../lib/api.js";
import { formatAge, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

const ROLES: Record<string, string> = {
  viewer: "a viewer",
  reviewer: "a reviewer",
  admin: "an administrator",
};
/** One role or several, as the log holds them: names separated by commas. */
const role = (value: unknown) =>
  String(value)
    .split(", ")
    .map((name) => ROLES[name] ?? name)
    .join(", ");

/** What happened, in words; the actor comes before it. */
export function describeEvent({ action, subject, details }: AuditEventView): string {
  const who = subject ?? "";
  switch (action) {
    case "user.added":
      return `added ${who} as ${role(details.role)}`;
    case "user.role_changed":
      return details.role === null
        ? `took the role of ${who} away`
        : `made ${who} ${role(details.role)}${details.before ? `, before ${role(details.before)}` : ""}`;
    case "user.password_reset":
      return `set a new password for ${who}`;
    case "user.password_changed":
      return "changed their password";
    case "secrets.downloaded":
      return `downloaded the secrets (${Array.isArray(details.names) ? details.names.join(", ") : "encrypted"})`;
    case "user.removed":
      return `took all access from ${who}`;
    case "settings.stored":
      return `stored the settings as ${who}${details.comment ? `: ${String(details.comment)}` : ""}`;
    case "secret.set":
      return `set the secret ${who}`;
    case "secret.removed":
      return `removed the secret ${who}`;
    case "model_credential.set":
      return `set the model credential ${who}`;
    case "model_provider.set":
      return `set up the model provider ${who}${typeof details.upstream === "string" ? ` at ${details.upstream}` : typeof details.kind === "string" ? ` (${details.kind})` : ""}`;
    case "model_provider.remove":
      return `removed the model provider ${who}`;
    default:
      return `${action} ${who}`.trim();
  }
}

/** Who changed what of nightmill, and when. For administrators. */
export function AuditPage() {
  const session = useQuery(sessionQuery).data;
  if (session && session.role !== "admin") {
    return <Message>Only an administrator can see the audit log.</Message>;
  }
  return <Audit />;
}

/** Whether the hash chain over the entries is whole, and its last entry, to write down elsewhere. */
function ChainCheck() {
  const check = useMutation({ mutationFn: verifyAuditLog });
  const result = check.data;
  return (
    <div className="mb-4 max-w-4xl text-sm">
      <Button variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>
        {check.isPending ? "Checking…" : "Check that nothing was changed"}
      </Button>
      {check.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {check.error.message}
        </p>
      )}
      {result && (
        <div role="status" className="mt-2">
          {result.ok ? (
            <p>
              The log is whole: {result.entries} {result.entries === 1 ? "entry" : "entries"}, each
              chained to the one before.
            </p>
          ) : (
            <p className="text-destructive">
              The log is broken at entry {result.broken?.seq}: {result.broken?.reason}.
            </p>
          )}
          {result.head && (
            <p className="mt-1 break-all text-muted-foreground">
              {result.ok ? "Last" : "Last whole"} entry {result.head.seq}:{" "}
              <code>{result.head.hash}</code>. Written down elsewhere, it shows later that nothing
              up to it changed.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Audit() {
  const now = useNow(60_000);
  const log = useInfiniteQuery({
    queryKey: ["audit"],
    queryFn: ({ pageParam }) => auditPage(pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.more ? last.events.at(-1)?.id : undefined),
  });
  const events = log.data?.pages.flatMap((page) => page.events) ?? [];

  return (
    <>
      <title>Audit log · nightmill</title>
      <h1 className="font-semibold text-xl">Audit log</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        Who changed accounts, settings, secrets and model access, and when. nightmill never changes
        or removes anything here, and it never holds a password or a secret. What happens to tickets
        is on each ticket.
      </p>
      <ChainCheck />
      {log.isError && <Message error>Cannot read the audit log: {log.error.message}</Message>}
      {log.isSuccess && events.length === 0 && <Message>Nothing has happened yet.</Message>}
      {events.length > 0 && (
        <Card className="relative max-w-4xl overflow-x-auto">
          <table className="w-full text-sm">
            <tbody>
              {events.map((event) => (
                <tr key={event.id} className="border-t first:border-t-0">
                  <td
                    className="whitespace-nowrap p-3 align-top text-muted-foreground"
                    title={formatDateTime(event.at)}
                  >
                    {formatAge(event.at, now)}
                  </td>
                  <td className="p-3">
                    <span className="font-medium">{event.actor}</span> {describeEvent(event)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {log.hasNextPage && (
        <Button
          variant="outline"
          className="mt-4"
          onClick={() => log.fetchNextPage()}
          disabled={log.isFetchingNextPage}
        >
          Show older
        </Button>
      )}
    </>
  );
}
