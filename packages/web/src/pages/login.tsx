import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { login, sessionQuery } from "../lib/api.js";

export function LoginPage() {
  const client = useQueryClient();
  const attempt = useMutation({
    mutationFn: ({ email, password }: { email: string; password: string }) =>
      login(email, password),
    onSuccess: (session) => client.setQueryData(sessionQuery.queryKey, session),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    attempt.mutate({ email: String(data.get("email")), password: String(data.get("password")) });
  };
  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <title>Log in · nightmill</title>
      <Card className="w-full max-w-sm p-6">
        <h1 className="mb-4 font-semibold text-xl">nightmill</h1>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2 text-sm">
            <label htmlFor="email" className="block">
              E-mail address
            </label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              required
              autoFocus
            />
          </div>
          <div className="space-y-2 text-sm">
            <label htmlFor="password" className="block">
              Password
            </label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          </div>
          {attempt.isError && (
            <p role="alert" className="text-destructive text-sm">
              {attempt.error.message}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={attempt.isPending}>
            Log in
          </Button>
        </form>
        <p className="mt-4 text-muted-foreground text-xs">
          No account? Create one on the server with <code>nightmill user add</code>.
        </p>
      </Card>
    </main>
  );
}
