import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  ApiError,
  changePassword,
  personalTokensQuery,
  revokePersonalToken,
  rolesQuery,
  sessionQuery,
} from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { decidesText, titleOf } from "./roles-editor.js";

/** The server checks this too. */
const MIN_LENGTH = 15;

/** The command lines signed in as you, to sign them out. */
function CommandLines() {
  const client = useQueryClient();
  const tokens = useQuery(personalTokensQuery).data?.tokens;
  const revoke = useMutation({
    mutationFn: revokePersonalToken,
    onSuccess: () => client.invalidateQueries({ queryKey: personalTokensQuery.queryKey }),
  });
  return (
    <section aria-labelledby="command-lines" className="mb-6 max-w-xl space-y-2 text-sm">
      <h2 id="command-lines" className="font-medium">
        Command line
      </h2>
      <p className="text-muted-foreground">
        Follow runs, decide gates and take over tickets from your terminal: install{" "}
        <code>nightmill</code>, then run <code>nightmill login {window.location.origin}</code>.
      </p>
      {tokens && tokens.length > 0 && (
        <ul className="divide-y rounded-md border">
          {tokens.map((token) => (
            <li key={token.id} className="flex items-center justify-between gap-3 p-2">
              <span>
                {token.name.replace(/^cli-/, "")}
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
      <title>Your account · nightmill</title>
      <h1 className="font-semibold text-2xl tracking-tight">Your account</h1>
      <p className="mt-1 mb-4 break-words text-muted-foreground text-sm">{email}</p>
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
      <CommandLines />
      {session?.hasPassword === false ? (
        <p className="max-w-xl text-muted-foreground text-sm">
          You log in through your organization's login service. Your password and your role are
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
                Your password is changed. Everywhere else you were logged in, you are logged out.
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
