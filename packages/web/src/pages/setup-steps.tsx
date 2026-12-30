import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useState } from "react";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { Badge } from "../components/ui/badge.js";
import { Button, buttonClass } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { UpdateNotice } from "../components/update-notice.js";
import {
  policiesQuery,
  projectsQuery,
  sessionQuery,
  settingsQuery,
  startGitHubApp,
} from "../lib/api.js";
import { Backups, useBackups } from "./backups.js";
import { CodeHosts } from "./code-hosts.js";
import { useModelAccessDone } from "./model-access.js";
import { NewProjectForm, ProjectsInFile } from "./new-project.js";
import { RecordingsSetup } from "./recordings-setup.js";
import { SignInSetup } from "./sign-in-setup.js";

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
  const scm = settings.data?.settings.scm as
    | { github?: { appId?: string }; gitlab?: unknown; bitbucket?: unknown }
    | undefined;
  const github = scm?.github;
  const gitlab = scm?.gitlab ?? scm?.bitbucket;
  const modelDone = useModelAccessDone();
  const models = useQuery(policiesQuery).data?.models;
  const modelsChosen = models?.aliases.default !== undefined;
  const backups = useBackups();
  const oidc = (settings.data?.settings.login as { oidc?: Record<string, unknown> } | undefined)
    ?.oidc;

  return (
    <>
      <PageHeader
        title="Setup checklist"
        description="What nightmill needs to work on your tickets, and what is done. Everything here can be changed later."
        docs="web.md#setup"
        actions={
          <Link to="/welcome" className={buttonClass("outline")}>
            Open the guided setup
          </Link>
        }
      />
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
        <Step id="administrator" number={1} title="Administrator" done>
          <p>
            You are an administrator. Add your team under{" "}
            <Link to="/people" className="text-primary underline underline-offset-4">
              People
            </Link>
            .
          </p>
        </Step>
        <Step
          id="code-hosts"
          number={2}
          title="Your code"
          done={github?.appId !== undefined || gitlab !== undefined}
        >
          <CodeHosts />
        </Step>
        <Step id="model-access" number={3} title="Model access" done={modelDone === true}>
          <p>
            {modelDone
              ? "A model provider is ready to use."
              : "Set up at least one model provider, with its key or subscription."}{" "}
            <Link to="/model-access" className="text-primary underline underline-offset-4">
              {modelDone ? "See and change them" : "Set up model access"}
            </Link>
          </p>
        </Step>
        <Step id="models" number={4} title="Models" done={modelsChosen}>
          <p>
            {modelsChosen
              ? `Projects use ${models?.aliases.default} by default${models?.allowed.length ? `, and may use ${models.allowed.length} allowed models or patterns` : ", and may use any model"}.`
              : "Choose the models your projects may use, and the one they use by default."}{" "}
            <Link to="/models" className="text-primary underline underline-offset-4">
              {modelsChosen ? "Change them" : "Choose the models"}
            </Link>
          </p>
        </Step>
        <Step id="add-project" number={5} title="Projects" done={(projects?.length ?? 0) > 0}>
          <p>
            {projects?.length ? (
              <>
                nightmill works on {projects.map(({ name }) => name).join(", ")}:{" "}
                <Link to="/projects" className="text-primary underline underline-offset-4">
                  see and change them
                </Link>
                .
              </>
            ) : (
              "No project yet."
            )}
          </p>
          {settings.data?.sources.projects === "file" ? (
            <ProjectsInFile />
          ) : (
            (github?.appId !== undefined || gitlab !== undefined) && <NewProjectForm />
          )}
        </Step>
        {backups && (
          <Step id="backups" number={6} title="Backups" done={backups.done}>
            <Backups {...backups} />
          </Step>
        )}
        <Step
          id="sign-in"
          number={backups ? 7 : 6}
          title="Sign-in for your team (optional)"
          done={oidc !== undefined}
        >
          {settings.data?.sources.login === "file" ? (
            <p>nightmill.yaml sets the sign-in: change it there.</p>
          ) : (
            settings.data && <SignInSetup current={oidc} />
          )}
        </Step>
        <Step id="recordings" number={backups ? 8 : 7} title="Test recordings (optional)">
          <RecordingsSetup />
        </Step>
      </ol>
    </>
  );
}

function Step({
  id,
  number,
  title,
  done = false,
  children,
}: {
  /** Where the settings search leads. */
  id: string;
  number: number;
  title: string;
  done?: boolean;
  children: ReactNode;
}) {
  return (
    <li id={id}>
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
