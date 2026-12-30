import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { Button, buttonClass } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { cliLoginQuery, decideCliLogin, sessionQuery } from "../lib/api.js";

/**
 * Where a command line's sign-in is confirmed: the person compares the code
 * with the one their terminal shows, and lets it act as them, or not.
 */
export function CliLoginPage() {
  const search: { code?: unknown } = useSearch({ strict: false });
  const code = typeof search.code === "string" ? search.code : "";
  const session = useQuery(sessionQuery).data;
  const waiting = useQuery({
    ...cliLoginQuery(code),
    enabled: /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/i.test(code),
  });
  const decide = useMutation({ mutationFn: (approve: boolean) => decideCliLogin(code, approve) });

  // The Mac app signs in the same way, in a window of its own that stays signed in.
  const app = /^(cli-)?nightmill-app\b/.test(waiting.data?.name ?? "");
  const what = app ? "The nightmill app" : "The command line";
  let body: React.ReactNode;
  if (decide.isSuccess) {
    body = decide.variables ? (
      app ? (
        <div className="space-y-3" role="status">
          <p>The nightmill app is signed in, and so is this window.</p>
          <Link to="/" className={buttonClass()}>
            Go on to nightmill
          </Link>
        </div>
      ) : (
        <p role="status">
          The command line is signed in. You can close this page and go back to the terminal.
        </p>
      )
    ) : (
      <p role="status">Refused. {what} is not signed in.</p>
    );
  } else if (waiting.isError || code === "") {
    body = (
      <Message error>
        No command line waits for this code. Run <code>nightmill login</code> again.
      </Message>
    );
  } else if (waiting.data) {
    body = (
      <div className="space-y-3">
        <p>
          {app ? "The nightmill app" : "A command line"} on{" "}
          <strong>
            {waiting.data.name.replace(/^cli-/, "").replace(/^nightmill-app-on-/, "")}
          </strong>
          , from the address <code>{waiting.data.address}</code>, wants to act as you,{" "}
          {session?.user.email}, with your roles: read tickets and their runs, decide gates and take
          over tickets. It cannot change settings, people or secrets.
        </p>
        <p>
          Does {app ? "the app" : "your terminal"} show{" "}
          <code className="font-semibold text-base">{code.toUpperCase()}</code>? Allow it only if
          you started it yourself, just now.
        </p>
        <p className="text-muted-foreground text-xs">
          It stays signed in for 90 days, until you sign it out there or under{" "}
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
      <title>Sign in the command line · nightmill</title>
      <Card className="max-w-xl space-y-3 p-4 text-sm">
        <h1 className="font-semibold text-xl">Sign in the command line</h1>
        {body}
      </Card>
    </>
  );
}
