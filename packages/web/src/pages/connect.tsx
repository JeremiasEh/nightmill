import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { decideOAuthRequest, oauthRequestQuery, sessionQuery } from "../lib/api.js";
import { away } from "../lib/away.js";

/** Where the browser goes back to, as a person reads it. */
function destination(uri: string): string {
  try {
    const url = new URL(uri);
    if (url.protocol === "http:") return `${url.hostname}, on this computer`;
    if (url.protocol === "https:") return url.host;
    return `${url.protocol}// (an app on this computer)`;
  } catch {
    return uri;
  }
}

/**
 * Where a person lets an app act as them, such as Claude Code, Codex or
 * ChatGPT through nightmill's MCP server: the app sent them here, and gets a
 * token only if they allow it.
 */
export function ConnectPage() {
  const search: { request?: unknown } = useSearch({ strict: false });
  const id = typeof search.request === "string" ? search.request : "";
  const session = useQuery(sessionQuery).data;
  const waiting = useQuery({ ...oauthRequestQuery(id), enabled: /^[A-Za-z0-9_-]{1,64}$/.test(id) });
  const decide = useMutation({
    mutationFn: (approve: boolean) => decideOAuthRequest(id, approve),
    // Back to the app: with a code it trades for a token, or with a refusal.
    onSuccess: ({ redirect }) => away.to(redirect),
  });

  let body: React.ReactNode;
  if (decide.isSuccess) {
    body = (
      <p role="status">
        {decide.variables
          ? "Allowed. Going back to the app: you can close this page once it says it is connected."
          : "Refused. Going back to the app."}
      </p>
    );
  } else if (waiting.isError || id === "") {
    body = <Message error>No app waits here any more. Connect again from the app.</Message>;
  } else if (waiting.data) {
    const { client, redirectUri } = waiting.data;
    body = (
      <div className="space-y-3">
        <p>
          An app that calls itself <strong>{client}</strong> wants to act as you,{" "}
          {session?.user.email}, with your roles: see your projects, tickets and their runs, decide
          gates, answer agents, and retry, cancel or start work where you may. It cannot change
          settings, people or secrets.
        </p>
        <p>
          It goes back to <strong>{destination(redirectUri)}</strong>. Any app can call itself{" "}
          {client}: allow it only if you connected it yourself, just now.
        </p>
        <p className="text-muted-foreground text-xs">
          It stays connected for 90 days, until you sign it out under{" "}
          <Link to="/account" className="underline underline-offset-4">
            Your account
          </Link>
          .
        </p>
        {decide.isError && <Message error>{decide.error.message}</Message>}
        <div className="flex gap-2">
          <Button onClick={() => decide.mutate(true)} disabled={decide.isPending}>
            Allow
          </Button>
          <Button
            variant="outline"
            onClick={() => decide.mutate(false)}
            disabled={decide.isPending}
          >
            Refuse
          </Button>
        </div>
      </div>
    );
  }
  return (
    <>
      <title>Connect an app · nightmill</title>
      <Card className="max-w-xl space-y-3 p-4 text-sm">
        <h1 className="font-semibold text-xl">Connect an app</h1>
        {body}
      </Card>
    </>
  );
}
