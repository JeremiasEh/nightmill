import type { LoginProblem } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { Button, buttonClass } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { login, loginQuery, OIDC_LOGIN, sessionQuery } from "../lib/api.js";
import { SetupPage } from "./setup.js";

const PROBLEMS: Record<LoginProblem, string> = {
  failed: "That login did not work. Try again.",
  unavailable: "The sign-in service cannot be reached right now.",
  email: "The sign-in service does not confirm your e-mail address. Ask who runs it.",
  role: "You have no access to this nightmill. Ask its administrator for a role.",
  taken: "Your e-mail address belongs to another account here. Ask the administrator.",
};

/** Why the provider sent the browser back without a login. */
function loginProblem(): string | undefined {
  const problem = new URLSearchParams(window.location.search).get("login") ?? "";
  return Object.hasOwn(PROBLEMS, problem) ? PROBLEMS[problem as LoginProblem] : undefined;
}

export function LoginPage() {
  const options = useQuery(loginQuery).data;
  if (options?.setup) return <SetupPage />;
  return <PasswordLogin provider={options?.oidc ?? null} />;
}

function PasswordLogin({ provider }: { provider: { name: string } | null }) {
  const problem = loginProblem();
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
      <title>Sign in · nightmill</title>
      <Card className="w-full max-w-sm p-6">
        <h1 className="mb-4 font-semibold text-xl">nightmill</h1>
        {problem && (
          <p role="alert" className="mb-4 text-destructive text-sm">
            {problem}
          </p>
        )}
        {provider && (
          <div className="mb-4 space-y-4">
            <a href={OIDC_LOGIN} className={buttonClass("default", "w-full")}>
              Sign in with {provider.name}
            </a>
            <p className="text-center text-muted-foreground text-xs">or with a password</p>
          </div>
        )}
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
              autoFocus={!provider}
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
          <Button
            type="submit"
            variant={provider ? "outline" : "default"}
            className="w-full"
            disabled={attempt.isPending}
          >
            Sign in
          </Button>
        </form>
        <p className="mt-4 text-muted-foreground text-xs">
          No password? An administrator can create one on the server with{" "}
          <code>nightmill user add</code>.
        </p>
      </Card>
    </main>
  );
}
