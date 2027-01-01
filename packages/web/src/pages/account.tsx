import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { PageHeader } from "../components/page-header.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  ApiError,
  addPushSubscription,
  changePassword,
  personalTokensQuery,
  pushQuery,
  removePushSubscription,
  revokePersonalToken,
  rolesQuery,
  sessionQuery,
  testPush,
} from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { formatDateTime } from "../lib/format.js";
import { pushSupport, thisDevice, turnOff, turnOn } from "../lib/push.js";
import { decidesText, titleOf } from "./roles-editor.js";

/** The server checks this too. */
const MIN_LENGTH = 15;

/** A personal token's name as a person reads it: the computer, or the assistant. */
function tokenLabel(name: string): string {
  const assistant = /^mcp\.(.+)\.[0-9a-f]{6}$/.exec(name);
  if (assistant) return `${assistant[1]} (assistant)`;
  return name.replace(/^cli-/, "");
}

/** The command lines and assistants signed in as you, to sign them out. */
function CommandLines() {
  const client = useQueryClient();
  const docs = useDocs();
  const tokens = useQuery(personalTokensQuery).data?.tokens;
  const revoke = useMutation({
    mutationFn: revokePersonalToken,
    onSuccess: () => client.invalidateQueries({ queryKey: personalTokensQuery.queryKey }),
  });
  return (
    <section aria-labelledby="command-lines" className="mb-6 max-w-xl space-y-2 text-sm">
      <h2 id="command-lines" className="font-medium">
        Command line and assistants
      </h2>
      <p className="text-muted-foreground">
        Follow runs, decide gates and take over tickets from your terminal: install{" "}
        <code>nightmill</code>, then run <code>nightmill login {window.location.origin}</code>.
      </p>
      <p className="text-muted-foreground">
        Or ask Claude Code, Codex, ChatGPT or another assistant that speaks MCP: add the MCP server{" "}
        <code>{window.location.origin}/api/v1/mcp</code>, such as with{" "}
        <code>claude mcp add --transport http nightmill {window.location.origin}/api/v1/mcp</code>.
        It signs in here, as you. See{" "}
        <a
          href={docs("assistants.md")}
          className="underline underline-offset-4"
          target="_blank"
          rel="noreferrer"
        >
          Assistants
        </a>
        .
      </p>
      {tokens && tokens.length > 0 && (
        <ul className="divide-y rounded-md border">
          {tokens.map((token) => (
            <li key={token.id} className="flex items-center justify-between gap-3 p-2">
              <span>
                {tokenLabel(token.name)}
                <span className="block text-muted-foreground text-xs">
                  Signed in {formatDateTime(token.createdAt)}
                  {token.lastUsedAt ? `, last used ${formatDateTime(token.lastUsedAt)}` : ""}; until{" "}
                  {formatDateTime(token.expiresAt)}
                </span>
              </span>
              <Button
                variant="outline"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(token.id)}
              >
                Sign out
              </Button>
            </li>
          ))}
        </ul>
      )}
      {revoke.isError && <p className="text-destructive">{revoke.error.message}</p>}
    </section>
  );
}

/** Push messages on the person's phones and browsers. */
function PushMessages() {
  const client = useQueryClient();
  const { data } = useQuery(pushQuery);
  const support = pushSupport();
  const [device, setDevice] = useState(thisDevice);
  const refresh = () => client.invalidateQueries({ queryKey: pushQuery.queryKey });
  const on = useMutation({
    mutationFn: (publicKey: string) => turnOn(publicKey, addPushSubscription),
    onSettled: () => {
      setDevice(thisDevice());
      void refresh();
    },
  });
  const off = useMutation({
    mutationFn: () => turnOff(removePushSubscription),
    onSettled: () => {
      setDevice(thisDevice());
      void refresh();
    },
  });
  const remove = useMutation({ mutationFn: removePushSubscription, onSettled: refresh });
  const test = useMutation({ mutationFn: testPush });
  if (data === undefined) return null;
  const subscriptions = data.subscriptions;
  const here = device !== null && subscriptions.some(({ id }) => id === device);
  const error = on.error ?? off.error ?? remove.error ?? test.error;

  return (
    <section aria-labelledby="push" className="mb-6 max-w-xl space-y-2 text-sm">
      <h2 id="push" className="font-medium">
        On your phone
      </h2>
      <p className="text-muted-foreground">
        nightmill can tell you on your phone or in your browser when a ticket waits for you: a
        decision, an agent's question, or, for administrators, a ticket that is blocked. The message
        opens the ticket, where you decide.
      </p>
      {data.publicKey === null ? (
        <p className="text-muted-foreground">
          Push messages are off on this instance: they need its address to be https, and the secrets
          key.
        </p>
      ) : support === "app" ? (
        <p className="text-muted-foreground">
          The Mac app tells you itself, in its menu bar panel. Turn them on here in your phone's
          browser.
        </p>
      ) : support === "install" ? (
        <p>
          On an iPhone or iPad, add nightmill to your home screen first: Share, then{" "}
          <span className="font-medium">Add to Home Screen</span>. Open it from there and turn the
          messages on on this page.
        </p>
      ) : support === "unsupported" ? (
        <p className="text-muted-foreground">This browser cannot get push messages.</p>
      ) : null}
      {data.publicKey !== null && (support === "ready" || subscriptions.length > 0) && (
        <div className="flex flex-wrap gap-2">
          {support === "ready" &&
            (here ? (
              <Button variant="outline" disabled={off.isPending} onClick={() => off.mutate()}>
                Turn off on this device
              </Button>
            ) : (
              <Button
                disabled={on.isPending}
                onClick={() => data.publicKey !== null && on.mutate(data.publicKey)}
              >
                {on.isPending ? "Turning on…" : "Turn on on this device"}
              </Button>
            ))}
          {subscriptions.length > 0 && (
            <Button variant="outline" disabled={test.isPending} onClick={() => test.mutate()}>
              Send a test message
            </Button>
          )}
        </div>
      )}
      {test.data && (
        <p role="status">
          {test.data.failed === 0
            ? `Sent to ${test.data.sent === 1 ? "your device" : `your ${test.data.sent} devices`}.`
            : `Sent to ${test.data.sent}; ${test.data.failed} could not be reached.`}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error.message}
        </p>
      )}
      {subscriptions.length > 0 && (
        <ul aria-label="Your devices" className="divide-y rounded-md border">
          {subscriptions.map((subscription) => (
            <li key={subscription.id} className="flex items-center justify-between gap-3 p-2">
              <span>
                {subscription.label}
                {subscription.id === device && (
                  <span className="text-muted-foreground"> (this device)</span>
                )}
                <span className="block text-muted-foreground text-xs">
                  Since {formatDateTime(subscription.createdAt)}
                  {subscription.lastSentAt
                    ? `, last message ${formatDateTime(subscription.lastSentAt)}`
                    : ""}
                </span>
              </span>
              <Button
                variant="outline"
                disabled={remove.isPending}
                onClick={() => remove.mutate(subscription.id)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AccountPage() {
  const { data: session } = useQuery(sessionQuery);
  const roles = useQuery(rolesQuery).data?.roles;
  const client = useQueryClient();
  const [different, setDifferent] = useState(false);
  const change = useMutation({
    mutationFn: ({ current, next }: { current: string; next: string }) =>
      changePassword(current, next),
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401) {
        client.setQueryData(sessionQuery.queryKey, null);
      }
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const next = String(data.get("next"));
    const same = next === data.get("again");
    setDifferent(!same);
    change.reset();
    if (!same) return;
    change.mutate(
      { current: String(data.get("current")), next },
      { onSuccess: () => form.reset() },
    );
  };
  const error = different ? "The new passwords are not the same." : change.error?.message;
  const email = session?.user.email ?? "";

  return (
    <>
      <PageHeader title="Your account" description={email} docs="web.md#account" />
      {session && (
        <p className="mb-4 max-w-xl text-sm">
          {session.roles.length > 0
            ? `${session.roles.length === 1 ? "Your role" : "Your roles"}: ${session.roles.map((name) => titleOf(roles, name)).join(", ")}. `
            : ""}
          You {decidesText({ ...session, access: session.role }, true)}.
        </p>
      )}
      <p className="mb-4 max-w-xl text-muted-foreground text-sm">
        Scripts and other tools can work with nightmill too: see the{" "}
        <Link to="/api-reference" className="text-primary underline underline-offset-4">
          API reference
        </Link>
        .
      </p>
      <PushMessages />
      <CommandLines />
      {session?.hasPassword === false ? (
        <p className="max-w-xl text-muted-foreground text-sm">
          You sign in through your company's identity provider. Your password and your roles are
          managed there.
        </p>
      ) : (
        <Card className="max-w-sm p-4">
          <h2 id="change-password" className="mb-3 font-medium">
            Change password
          </h2>
          <form onSubmit={submit} className="space-y-4">
            {/* Tells password managers which account this is. */}
            <input type="text" autoComplete="username" value={email} readOnly hidden />
            <Field name="current" label="Current password" autoComplete="current-password" />
            <Field
              name="next"
              label="New password"
              autoComplete="new-password"
              minLength={MIN_LENGTH}
              hint={`At least ${MIN_LENGTH} characters, such as a sentence.`}
            />
            <Field name="again" label="New password again" autoComplete="new-password" />
            {error !== undefined && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
            {change.isSuccess && !different && (
              <p role="status" className="text-sm">
                Your password is changed. Everywhere else you were signed in, you are signed out.
              </p>
            )}
            <Button type="submit" disabled={change.isPending}>
              Change password
            </Button>
          </form>
        </Card>
      )}
    </>
  );
}

function Field({
  name,
  label,
  hint,
  autoComplete,
  minLength,
}: {
  name: string;
  label: string;
  hint?: string;
  autoComplete: string;
  minLength?: number;
}) {
  return (
    <div className="space-y-2 text-sm">
      <label htmlFor={name} className="block">
        {label}
      </label>
      <Input
        id={name}
        name={name}
        type="password"
        autoComplete={autoComplete}
        minLength={minLength}
        maxLength={200}
        aria-describedby={hint && `${name}-hint`}
        required
      />
      {hint && (
        <p id={`${name}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </div>
  );
}
