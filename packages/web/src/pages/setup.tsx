import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { loginQuery, sessionQuery, setUpFirstAdmin } from "../lib/api.js";

/** The server checks this too. */
const MIN_LENGTH = 15;

/** The code from the link in the server's log, which puts it after `#setup=`. */
function codeFromAddress(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get("setup") ?? "";
}

/** Shown until nightmill has an administrator: makes the first one. */
export function SetupPage() {
  const client = useQueryClient();
  const [code] = useState(codeFromAddress);
  const [different, setDifferent] = useState(false);
  const setup = useMutation({
    mutationFn: setUpFirstAdmin,
    onSuccess: (session) => {
      // The code is used up; it should not stay in the address or the history.
      if (window.location.hash !== "") {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
      client.setQueryData(loginQuery.queryKey, (old) => old && { ...old, setup: false });
      client.setQueryData(sessionQuery.queryKey, session);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get("password"));
    const same = password === data.get("again");
    setDifferent(!same);
    setup.reset();
    if (!same) return;
    setup.mutate({
      code: String(data.get("code")),
      name: String(data.get("name")),
      email: String(data.get("email")),
      password,
    });
  };
  const error = different ? "The passwords are not the same." : setup.error?.message;

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <title>Set up · nightmill</title>
      <Card className="w-full max-w-md p-6">
        <h1 className="font-semibold text-xl">Set up nightmill</h1>
        <p className="mt-2 mb-5 text-muted-foreground text-sm">
          Create the first administrator. They can add everyone else afterwards.
        </p>
        <form onSubmit={submit} className="space-y-4">
          {code === "" ? (
            <Field
              name="code"
              label="Setup code"
              hint="The server writes it to its log when it starts: docker compose logs server | grep setup"
              autoComplete="off"
              autoFocus
            />
          ) : (
            <input type="hidden" name="code" value={code} />
          )}
          <Field name="name" label="Your name" autoComplete="name" autoFocus={code !== ""} />
          <Field name="email" label="E-mail address" type="email" autoComplete="username" />
          <Field
            name="password"
            label="Password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_LENGTH}
            hint={`At least ${MIN_LENGTH} characters, such as a sentence.`}
          />
          <Field name="again" label="Password again" type="password" autoComplete="new-password" />
          {error !== undefined && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={setup.isPending}>
            Create administrator
          </Button>
        </form>
      </Card>
    </main>
  );
}

function Field({
  name,
  label,
  hint,
  type = "text",
  autoComplete,
  autoFocus,
  minLength,
}: {
  name: string;
  label: string;
  hint?: string;
  type?: "text" | "email" | "password";
  autoComplete: string;
  autoFocus?: boolean;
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
        type={type}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        minLength={minLength}
        maxLength={type === "password" ? 200 : 320}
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
