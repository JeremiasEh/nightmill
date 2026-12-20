import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useState } from "react";
import { Message } from "../components/message.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { UpdateNotice } from "../components/update-notice.js";
import { projectsQuery, sessionQuery, settingsQuery, startGitHubApp } from "../lib/api.js";
import { Backups, useBackups } from "./backups.js";
import { ModelAccess, useModelAccessDone } from "./model-access.js";
import { NewProjectForm } from "./new-project.js";
import { SignInForm } from "./sign-in-setup.js";

/** Why GitHub sent the browser back here, as `?github=`. */
export const GITHUB_RETURNS: Record<string, { text: string; error?: boolean }> = {
  installed: { text: "The GitHub App is installed. nightmill restarts to use it." },
  failed: {
    text: "GitHub did not create the app. Try again; the server's log says why.",
    error: true,
  },
  expired: {
    text: "That took longer than an hour, or was started elsewhere. Start again.",
    error: true,
  },
};

/** Posts the manifest to GitHub: only a form can, GitHub does not allow it from scripts. */
function postToGitHub(action: string, manifest: string) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

/** What nightmill still needs, one step after the other. For administrators. */
export function SetupStepsPage() {
  const session = useQuery(sessionQuery).data;
  if (session && session.role !== "admin") {
    return <Message>Only an administrator can set up nightmill.</Message>;
  }
  return <Steps />;
}

function Steps() {
  const settings = useQuery(settingsQuery);
  const projects = useQuery(projectsQuery).data?.projects;
  const returned = GITHUB_RETURNS[new URLSearchParams(window.location.search).get("github") ?? ""];
  const github = (settings.data?.settings.scm as { github?: { appId?: string } } | undefined)
    ?.github;
  const githubFromFile = settings.data?.sources.scm === "file";
  const modelDone = useModelAccessDone();
  const backups = useBackups();
  const oidc = (settings.data?.settings.login as { oidc?: Record<string, unknown> } | undefined)
    ?.oidc;

  return (
    <>
      <title>Setup · nightmill</title>
      <h1 className="font-semibold text-xl">Setup</h1>
      <p className="mt-1 mb-5 max-w-2xl text-muted-foreground text-sm">
        What nightmill needs to work on your tickets. Everything here can be changed later. New
        here?{" "}
        <Link to="/welcome" className="text-primary underline underline-offset-4">
          Open the guided setup
        </Link>
        : one step at a time, with what each is for.
      </p>
      <UpdateNotice />
      {returned && (
        <p
          role={returned.error ? "alert" : "status"}
          className={returned.error ? "mb-4 text-destructive text-sm" : "mb-4 text-sm"}
        >
          {returned.text}
        </p>
      )}
      {settings.isError && (
        <Message error>Cannot read the settings: {settings.error.message}</Message>
      )}
      <ol className="max-w-2xl space-y-4">
        <Step number={1} title="Administrator" done>
          <p>
            You are an administrator. Add your team under{" "}
            <Link to="/people" className="text-primary underline underline-offset-4">
              People
            </Link>
            .
          </p>
        </Step>
        <Step number={2} title="GitHub" done={github?.appId !== undefined}>
          {github?.appId !== undefined ? (
            <p>
              Connected through GitHub App {github.appId}
              {githubFromFile && ", set in nightmill.yaml"}. To let it work on more repositories,
              change the app's installation on GitHub.
            </p>
          ) : githubFromFile ? (
            <p>nightmill.yaml sets the code hosts: connect GitHub there.</p>
          ) : (
            <GitHubApp />
          )}
        </Step>
        <Step number={3} title="Model access" done={modelDone === true}>
          <ModelAccess />
        </Step>
        <Step number={4} title="Projects" done={(projects?.length ?? 0) > 0}>
          <p>
            {projects?.length
              ? `nightmill works on ${projects.length} project${projects.length === 1 ? "" : "s"}.`
              : "No project yet."}
          </p>
          {settings.data?.sources.projects === "file" ? (
            <p>nightmill.yaml sets the projects: add more there.</p>
          ) : (
            github?.appId !== undefined && <NewProjectForm />
          )}
        </Step>
        {backups && (
          <Step number={5} title="Backups" done={backups.done}>
            <Backups {...backups} />
          </Step>
        )}
        <Step
          number={backups ? 6 : 5}
          title="Sign-in for your team (optional)"
          done={oidc !== undefined}
        >
          {settings.data?.sources.login === "file" ? (
            <p>nightmill.yaml sets the sign-in: change it there.</p>
          ) : (
            settings.data && <SignInForm current={oidc} />
          )}
        </Step>
      </ol>
    </>
  );
}

function Step({
  number,
  title,
  done = false,
  children,
}: {
  number: number;
  title: string;
  done?: boolean;
  children: ReactNode;
}) {
  return (
    <li>
      <Card className="p-4">
        <h2 className="mb-2 flex items-center gap-2 font-medium">
          <span className="text-muted-foreground">{number}.</span> {title}
          {done && <Badge tone="success">done</Badge>}
        </h2>
        <div className="space-y-3 text-sm">{children}</div>
      </Card>
    </li>
  );
}

export function GitHubApp({ returnTo = "/setup" }: { returnTo?: "/setup" | "/welcome" }) {
  const [enterprise, setEnterprise] = useState(false);
  const start = useMutation({
    mutationFn: startGitHubApp,
    onSuccess: ({ action, manifest }) => postToGitHub(action, manifest),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    start.mutate({
      organization: String(data.get("organization") ?? ""),
      host: enterprise ? String(data.get("host") ?? "") : "github.com",
      returnTo,
    });
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <p>
        nightmill works through a GitHub App of your own. Create it with one click: GitHub shows
        what it may do, you confirm, and choose the repositories to install it on.
      </p>
      <div className="space-y-2">
        <label htmlFor="organization" className="block">
          Organization <span className="text-muted-foreground">(empty: your own account)</span>
        </label>
        <Input id="organization" name="organization" autoComplete="off" maxLength={39} />
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={enterprise}
          onChange={(event) => setEnterprise(event.target.checked)}
        />
        GitHub Enterprise Server
      </label>
      {enterprise && (
        <div className="space-y-2">
          <label htmlFor="host" className="block">
            Its host name
          </label>
          <Input id="host" name="host" placeholder="github.example.com" required />
        </div>
      )}
      {start.isError && (
        <p role="alert" className="text-destructive">
          {start.error.message}
        </p>
      )}
      <Button type="submit" disabled={start.isPending}>
        Create GitHub App
      </Button>
    </form>
  );
}
