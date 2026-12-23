import type { OnboardingStep, OnboardingView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { ExternalLink } from "../components/external-link.js";
import { Message } from "../components/message.js";
import { ModelRulesForm, suggestModels } from "../components/model-rules.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  libraryQuery,
  type ModelRules,
  modelAccessQuery,
  onboardingQuery,
  projectsQuery,
  saveOnboarding,
  sessionQuery,
  setLibraryModels,
  settingsQuery,
  usersQuery,
} from "../lib/api.js";
import { forgetPlan, readPlan } from "../lib/plan.js";
import { cn } from "../lib/utils.js";
import { Backups, useBackups } from "./backups.js";
import { CodeHosts } from "./code-hosts.js";
import { ModelAccess, useModelAccessDone } from "./model-access.js";
import { NewProjectForm, ProjectsInFile } from "./new-project.js";
import { InvitePeople } from "./people.js";
import { GITHUB_RETURNS } from "./setup-steps.js";
import { SignInSetup } from "./sign-in-setup.js";

type Answers = OnboardingView["answers"];

/** The docs of the latest release: the setup runs before anyone looks at versions. */
const DOCS = "https://nightmill.io/docs";

/** Kept for this browser tab only: "later" should not lock anyone out for good. */
export const GUIDE_LATER = "nightmill.guide.later";

/** The guided setup: one step at a time, only what the answers make relevant. */
export function WelcomePage() {
  const session = useQuery(sessionQuery).data;
  const onboarding = useQuery(onboardingQuery);
  if (session && session.role !== "admin") {
    return <Message>Only an administrator can set up nightmill.</Message>;
  }
  if (onboarding.isError) {
    return <Message error>Cannot load the guided setup: {onboarding.error.message}</Message>;
  }
  if (onboarding.data === undefined) return <Message>Loading…</Message>;
  return <Guide saved={onboarding.data} />;
}

interface StepInfo {
  id: OnboardingStep;
  title: string;
  /** Shown only for these answers. */
  applies?: (answers: Answers) => boolean;
}

const STEPS: StepInfo[] = [
  { id: "welcome", title: "Welcome" },
  { id: "code", title: "Your code" },
  { id: "models", title: "Models" },
  { id: "autonomy", title: "How much nightmill does alone" },
  { id: "team", title: "Your team", applies: ({ scale }) => scale !== "solo" },
  {
    id: "sign-in",
    title: "Sign-in with your company",
    applies: ({ scale, signIn }) => scale === "company" || signIn === "sso",
  },
  { id: "backups", title: "Backups" },
  { id: "project", title: "Your first project" },
  { id: "ready", title: "Ready" },
];

/** Which steps are done already, from what nightmill knows; not from the answers. */
function useDone(): Partial<Record<OnboardingStep, boolean>> {
  const settings = useQuery(settingsQuery).data;
  const projects = useQuery(projectsQuery).data?.projects;
  const users = useQuery(usersQuery).data?.users;
  const models = useModelAccessDone();
  const backups = useBackups();
  const scm = settings?.settings.scm as Record<string, { appId?: string }> | undefined;
  const login = settings?.settings.login as { oidc?: unknown } | undefined;
  return {
    code:
      scm?.github?.appId !== undefined || scm?.gitlab !== undefined || scm?.bitbucket !== undefined,
    models: models === true,
    team: (users?.length ?? 0) > 1,
    "sign-in": login?.oidc !== undefined,
    backups: backups?.done === true,
    project: (projects?.length ?? 0) > 0,
  };
}

function Guide({ saved }: { saved: OnboardingView }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  // A plan from nightmill's website fills in what it says; the steps still ask.
  const [planned] = useState(readPlan);
  const [answers, setAnswers] = useState<Answers>(() =>
    planned ? { ...saved.answers, ...planned, planned: true } : saved.answers,
  );
  const done = useDone();
  const steps = STEPS.filter(({ applies }) => applies?.(answers) ?? true);
  const returned = new URLSearchParams(window.location.search).get("github");
  // Back from GitHub: on at the step it was left for.
  const start = returned ? "code" : (answers.step ?? "welcome");
  const [current, setCurrent] = useState<OnboardingStep>(
    steps.some(({ id }) => id === start) ? start : "welcome",
  );
  const index = steps.findIndex(({ id }) => id === current);
  const step = steps[index] ?? (steps[0] as StepInfo);

  const save = useMutation({
    mutationFn: saveOnboarding,
    onSuccess: (view) => client.setQueryData(onboardingQuery.queryKey, view),
  });
  const { mutate } = save;
  // Once, with the answers the plan gave.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on opening
  useEffect(() => {
    if (planned) mutate({ answers }, { onSuccess: forgetPlan });
  }, [planned]);
  const go = (to: OnboardingStep, change: Partial<Answers> = {}) => {
    const next: Answers = { ...answers, ...change, step: to };
    setAnswers(next);
    setCurrent(to);
    save.mutate({ answers: next });
    window.scrollTo({ top: 0 });
  };
  const following = steps[index + 1]?.id;
  const previous = steps[index - 1]?.id;
  const onward = (change: Partial<Answers> = {}) => {
    const skipped = answers.skipped.filter((id) => id !== current);
    if (following) go(following, { ...change, skipped });
  };
  const skip = () => {
    if (!following) return;
    const skipped = answers.skipped.includes(current)
      ? answers.skipped
      : [...answers.skipped, current];
    go(following, { skipped });
  };
  const finish = () =>
    save.mutate(
      { answers: { ...answers, step: "ready" }, finished: true },
      { onSuccess: () => navigate({ to: "/" }) },
    );
  const later = () => {
    sessionStorage.setItem(GUIDE_LATER, "1");
    void navigate({ to: "/" });
  };

  return (
    <>
      <title>Getting started · nightmill</title>
      <div className="mx-auto grid max-w-5xl gap-6 md:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="Steps of the guided setup" className="text-sm">
          <p className="mb-2 font-medium">Getting started</p>
          <ol className="space-y-1">
            {steps.map(({ id, title }, position) => (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => go(id)}
                  aria-current={id === current ? "step" : undefined}
                  className={cn(
                    "flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted",
                    id === current && "bg-muted font-medium",
                  )}
                >
                  <span className="w-5 text-muted-foreground">
                    {done[id] ? "✓" : `${position + 1}.`}
                  </span>
                  <span className="min-w-0 flex-1">{title}</span>
                  {answers.skipped.includes(id) && !done[id] && (
                    <span className="text-muted-foreground text-xs">later</span>
                  )}
                </button>
              </li>
            ))}
          </ol>
          <button
            type="button"
            onClick={later}
            className="mt-4 px-2 text-muted-foreground text-xs underline underline-offset-4"
          >
            Continue later
          </button>
        </nav>

        <Card className="p-6">
          <p className="text-muted-foreground text-xs">
            Step {index + 1} of {steps.length}
          </p>
          <h1 className="mt-1 mb-4 font-semibold text-xl">{step.title}</h1>
          {save.isError && <Message error>Not saved: {save.error.message}</Message>}
          {planned && current === "welcome" && (
            <p role="status" className="mb-4 rounded-md bg-muted p-3 text-sm">
              Your plan from nightmill's website is filled in. Each step still shows it, and you can
              change anything.
            </p>
          )}
          <div className="space-y-4 text-sm">
            {current === "welcome" && <Welcome answers={answers} onChoose={onward} />}
            {current === "code" && <Code returned={returned} />}
            {current === "models" && <Models suggested={answers.models} />}
            {current === "autonomy" && (
              <Autonomy key={answers.scale} answers={answers} onDone={onward} />
            )}
            {current === "team" && <Team scale={answers.scale} />}
            {current === "sign-in" && <SignIn />}
            {current === "backups" && (
              <BackupsStep scale={answers.scale} copies={answers.backups === "s3"} />
            )}
            {current === "project" && <Project answers={answers} codeDone={done.code === true} />}
            {current === "ready" && <Ready steps={steps} answers={answers} done={done} onGo={go} />}
          </div>
          {/* The first steps continue with their own buttons: they need an answer. */}
          {current !== "welcome" && current !== "autonomy" && (
            <div className="mt-6 flex flex-wrap items-center gap-2 border-t pt-4">
              {previous && (
                <Button variant="ghost" onClick={() => go(previous)}>
                  Back
                </Button>
              )}
              <span className="flex-1" />
              {current === "ready" ? (
                <Button onClick={finish} disabled={save.isPending}>
                  Go to the board
                </Button>
              ) : (
                <>
                  {!done[current] && (
                    <Button variant="ghost" onClick={skip}>
                      Skip for now
                    </Button>
                  )}
                  <Button onClick={() => onward()}>Continue</Button>
                </>
              )}
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

/** A longer explanation, for whoever wants it. */
function More({ children }: { children: ReactNode }) {
  return (
    <details className="rounded-md border px-3 py-2">
      <summary className="cursor-pointer text-muted-foreground">What does this mean?</summary>
      <div className="mt-2 space-y-2">{children}</div>
    </details>
  );
}

function Choice({
  name,
  value,
  checked,
  title,
  text,
  onChange,
}: {
  name: string;
  value: string;
  checked: boolean;
  title: string;
  text: string;
  onChange: () => void;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer gap-3 rounded-md border p-3 hover:bg-muted",
        checked && "border-primary",
      )}
    >
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} />
      <span>
        <span className="block font-medium">{title}</span>
        <span className="block text-muted-foreground">{text}</span>
      </span>
    </label>
  );
}

const SCALES: { value: NonNullable<Answers["scale"]>; title: string; text: string }[] = [
  {
    value: "solo",
    title: "Just me",
    text: "You write the tickets and review the work. No team settings to bother with.",
  },
  {
    value: "team",
    title: "A team",
    text: "A few people write tickets and review. You invite them with an e-mail address.",
  },
  {
    value: "company",
    title: "A company",
    text: "Many people and teams: sign-in with your company's accounts, roles per project, backups kept elsewhere.",
  },
];

function Welcome({
  answers,
  onChoose,
}: {
  answers: Answers;
  onChoose: (change: Partial<Answers>) => void;
}) {
  const [scale, setScale] = useState(answers.scale);
  return (
    <>
      <p>
        nightmill turns tickets into reviewed pull requests. An agent does the work in a sandbox;
        you decide what gets merged.
      </p>
      <p>
        This guide takes about ten minutes. Each step explains what it is for, and anything can be
        skipped and changed later under Admin.
      </p>
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium">Who will use nightmill?</legend>
        {SCALES.map((each) => (
          <Choice
            key={each.value}
            name="scale"
            {...each}
            checked={scale === each.value}
            onChange={() => setScale(each.value)}
          />
        ))}
      </fieldset>
      <p className="text-muted-foreground">
        This only decides which steps follow; you can change it at any time.
      </p>
      <div className="flex justify-end">
        <Button disabled={scale === undefined} onClick={() => onChoose({ scale })}>
          Continue
        </Button>
      </div>
    </>
  );
}

function Code({ returned }: { returned: string | null }) {
  const back = returned ? GITHUB_RETURNS[returned] : undefined;
  return (
    <>
      <p>
        nightmill reads your repository, and proposes its work as pull requests there. It never
        pushes to your main branch.
      </p>
      {back && (
        <p role={back.error ? "alert" : "status"} className={back.error ? "text-destructive" : ""}>
          {back.text}
        </p>
      )}
      <CodeHosts returnTo="/welcome" />
      <More>
        <p>
          The GitHub App is yours: GitHub shows what it may do before you create it, and you choose
          the repositories. It may read and push code, open and merge pull requests, comment on
          issues and report statuses; it cannot change the repository's settings. Branch protection
          applies to it as to anyone.
        </p>
        <p>
          Tickets can be issues of the repository with a label, files in the repository, or Jira
          issues; the first project says which.
        </p>
      </More>
    </>
  );
}

/** The choices of the model step, by the names of the plan. */
const PLANNED_MODELS: Record<string, string> = {
  anthropic: "anthropic",
  claude: "claude",
  openai: "openai",
  bedrock: "bedrock",
  vertex: "vertex",
  own: "custom",
};

function Models({ suggested }: { suggested: Answers["models"] }) {
  return (
    <>
      <p>
        The agent uses a language model to write the code. Add the providers you use, and enter
        their keys: one is enough to start.
      </p>
      <ModelAccess suggested={suggested && PLANNED_MODELS[suggested]} />
      {suggested === "claude" && (
        <p className="text-muted-foreground">
          A subscription works once the operator allows it in the egress proxy (
          <code>allowSubscription</code>) and the agent signs in with it: under Admin → Agents.{" "}
          <ExternalLink href={`${DOCS}/deployment.html#using-a-claude-subscription`}>
            How
          </ExternalLink>
        </p>
      )}
      <CompanyModels />
      <More>
        <p>
          Your browser encrypts the key for the egress proxy, the one part of nightmill that calls
          the model. nightmill's server, its database and its backups never hold it, and the agent
          in its sandbox never sees it.
        </p>
        <p>
          Not sure which to take? The Anthropic API is the simplest start, with Claude's models
          suggested. With other providers, such as OpenAI, name the model; nightmill runs it with
          OpenCode instead of Claude Code, by itself. A model you run yourself, such as with Ollama,
          costs nothing per use but needs a strong machine, and writes weaker code than the large
          models.
        </p>
        <p>
          The key of your own model works only with the address you give: if someone changes the
          address, the key is not sent there. More in{" "}
          <ExternalLink href={`${DOCS}/egress.html#model-providers`}>model providers</ExternalLink>.
        </p>
      </More>
    </>
  );
}

/**
 * The models all projects use, filled in from the providers that are ready.
 * Later in the Library, with limits, and per project group or project.
 */
function CompanyModels() {
  const client = useQueryClient();
  const library = useQuery(libraryQuery);
  const access = useQuery(modelAccessQuery);
  const save = useMutation({
    mutationFn: (models: ModelRules) => setLibraryModels(models),
    onSuccess: () => client.invalidateQueries({ queryKey: ["library"] }),
  });
  if (library.data === undefined || access.data === undefined || !library.data.changeable) {
    return null;
  }
  const current = library.data.models;
  const suggested = suggestModels(access.data);
  const value =
    Object.keys(current.aliases).length > 0 ? current : { ...current, aliases: suggested.aliases };
  if (suggested.providers.length === 0 && Object.keys(current.aliases).length === 0) return null;
  return (
    <section className="space-y-2" aria-labelledby="company-models-title">
      <h3 id="company-models-title" className="font-medium">
        The models your projects use
      </h3>
      <p className="text-muted-foreground text-sm">
        Every project uses these unless it names others. You can limit which models projects may
        use, and set others for a project group or one project, in the Library.
      </p>
      <ModelRulesForm
        id="guide-models"
        key={JSON.stringify(value)}
        value={value}
        changeable
        onSave={(models) => save.mutate(models)}
        saving={save.isPending}
        error={save.error?.message}
      />
      {save.isSuccess && <p role="status">Saved. nightmill restarts to apply it.</p>}
    </section>
  );
}

const AUTONOMY: { value: NonNullable<Answers["autonomy"]>; title: string; text: string }[] = [
  {
    value: "none",
    title: "Ask me before every merge",
    text: "Every pull request waits for a person. The best way to start: you see how nightmill works.",
  },
  {
    value: "low",
    title: "Merge small, safe changes by itself",
    text: "Changes rated low risk, such as docs or tests, go in after the checks pass. The rest waits.",
  },
  {
    value: "medium",
    title: "Merge everything but risky changes",
    text: "Only changes rated high risk, such as to login, payments or the database, wait for a person.",
  },
];

const PRESETS: { value: NonNullable<Answers["preset"]>; title: string; text: string }[] = [
  {
    value: "direct",
    title: "Straight to code",
    text: "The agent works from the ticket as it is. Good for small, clear tickets.",
  },
  {
    value: "story",
    title: "A user story first",
    text: "The agent writes a story with acceptance criteria; you approve it before any code.",
  },
  {
    value: "architecture",
    title: "Story and architecture first",
    text: "As above, and the change to the architecture model is approved too. For larger systems.",
  },
];

/** A start for the monthly budget; empty for a company, which knows its own. */
const BUDGETS: Record<NonNullable<Answers["scale"]>, number | undefined> = {
  solo: 50,
  team: 500,
  company: undefined,
};

function Autonomy({
  answers,
  onDone,
}: {
  answers: Answers;
  onDone: (change: Partial<Answers>) => void;
}) {
  const [autonomy, setAutonomy] = useState(answers.autonomy ?? "none");
  const [preset, setPreset] = useState(
    answers.preset ?? (answers.scale === "solo" ? "direct" : "story"),
  );
  const [budget, setBudget] = useState(
    String(answers.monthUsd ?? BUDGETS[answers.scale ?? "solo"] ?? ""),
  );
  const monthUsd = Number(budget);
  return (
    <>
      <p>
        These are the defaults for your first project. Each project can change them later in its
        factory.yaml.
      </p>
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium">What may nightmill merge without you?</legend>
        {AUTONOMY.map((each) => (
          <Choice
            key={each.value}
            name="autonomy"
            {...each}
            checked={autonomy === each.value}
            onChange={() => setAutonomy(each.value)}
          />
        ))}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium">How does a ticket become code?</legend>
        {PRESETS.map((each) => (
          <Choice
            key={each.value}
            name="preset"
            {...each}
            checked={preset === each.value}
            onChange={() => setPreset(each.value)}
          />
        ))}
      </fieldset>
      <div className="space-y-1">
        <label htmlFor="month-usd" className="block font-medium">
          Most the models may cost per month, in US dollars
        </label>
        <Input
          id="month-usd"
          type="number"
          min={1}
          step={1}
          className="w-32"
          value={budget}
          onChange={(event) => setBudget(event.target.value)}
          aria-describedby="month-usd-hint"
        />
        <p id="month-usd-hint" className="text-muted-foreground">
          Empty: no limit. When it is reached, tickets wait until the next month or until you raise
          it.
        </p>
      </div>
      <More>
        <p>
          Every change is rated low, medium or high risk, by rules (which files it touches) and by a
          small model that reads the change. You see the rating and its reasons on the review page.
        </p>
        <p>
          A merge by nightmill itself also needs every check to pass. Work a person approved is
          always merged by a person.
        </p>
      </More>
      <div className="flex justify-end">
        <Button
          onClick={() =>
            onDone({ autonomy, preset, monthUsd: monthUsd > 0 ? monthUsd : undefined })
          }
        >
          Continue
        </Button>
      </div>
    </>
  );
}

function Team({ scale }: { scale: Answers["scale"] }) {
  return (
    <>
      <p>
        Add the people who write tickets and review the work, each in a role as in a company: a{" "}
        <strong>product owner</strong> approves stories and checks the result, a{" "}
        <strong>developer</strong> approves code and merges it, <strong>operations</strong> deploys,
        a <strong>stakeholder</strong> only looks, and <strong>administrators</strong> change
        settings too. You can rename the roles and change what they decide under People.
      </p>
      {scale === "company" && (
        <p className="text-muted-foreground">
          With sign-in through your company (the next step), people need no account here: they get
          their roles from their groups.
        </p>
      )}
      <InvitePeople />
      <p>
        Everyone can be changed later under{" "}
        <Link to="/people" className="text-primary underline underline-offset-4">
          People
        </Link>
        .
      </p>
    </>
  );
}

function SignIn() {
  const settings = useQuery(settingsQuery).data;
  const oidc = (settings?.settings.login as { oidc?: Record<string, unknown> } | undefined)?.oidc;
  return (
    <>
      <p>
        Let people sign in with the accounts of your company, such as Microsoft Entra ID, Okta,
        Google or Keycloak, through OpenID Connect. Groups can give roles, also per project.
      </p>
      {settings?.sources.login === "file" ? (
        <p>nightmill.yaml sets the sign-in: change it there.</p>
      ) : (
        settings && <SignInSetup current={oidc} />
      )}
      <More>
        <p>
          Your identity provider can also create and remove accounts through SCIM, so that someone
          who leaves loses access at once:{" "}
          <ExternalLink href={`${DOCS}/login.html#provisioning-with-scim`}>SCIM</ExternalLink>.
        </p>
        <p>Password login stays, for the day the provider is down.</p>
      </More>
    </>
  );
}

function BackupsStep({ scale, copies }: { scale: Answers["scale"]; copies: boolean }) {
  const backups = useBackups();
  return (
    <>
      <p>
        nightmill backs up its database every night, and checks each backup by restoring it. Nothing
        to do here, unless you want copies elsewhere.
      </p>
      {copies && (
        <p>
          You planned copies elsewhere: set them up under Admin → Setup → Backups, with
          S3-compatible storage, an Azure container or a WebDAV folder, and access that may write
          there.
        </p>
      )}
      {backups ? (
        <Backups {...backups} />
      ) : (
        <p className="text-muted-foreground">This installation makes no backups of its own.</p>
      )}
      <More>
        <p>
          Backups stay on this machine. If its disk can be lost, let nightmill copy them, encrypted,
          to S3-compatible storage, Azure Blob Storage or a WebDAV folder
          {scale === "company" ? ", which we recommend for a company" : ""}: under Admin → Setup →
          Backups.
        </p>
        <p>
          Keep the folders config and secrets elsewhere too: the database alone is not enough to
          restore nightmill.
        </p>
      </More>
    </>
  );
}

function Project({ answers, codeDone }: { answers: Answers; codeDone: boolean }) {
  const [added, setAdded] = useState<{ slug: string; tracker: "github" | "git" }>();
  const settings = useQuery(settingsQuery).data;
  if (settings?.sources.projects === "file") return <ProjectsInFile />;
  if (!codeDone) {
    return (
      <p>
        First connect where your code lives, in the step <strong>Your code</strong>; then choose the
        repository here.
      </p>
    );
  }
  return (
    <>
      <p>
        A project is one repository nightmill works on. It starts with the choices you made: you can
        still change them below.
      </p>
      {answers.tickets === "jira" && (
        <p>
          Tickets from Jira: connect Jira under Admin → Settings first, then choose its project for
          this repository there. <ExternalLink href={`${DOCS}/tracker-jira.html`}>How</ExternalLink>
        </p>
      )}
      {answers.tickets === "linear" && (
        <p>
          Tickets from Linear: store its API key and choose the team for this repository under Admin
          → Settings. <ExternalLink href={`${DOCS}/tracker-linear.html`}>How</ExternalLink>
        </p>
      )}
      <NewProjectForm
        defaults={{
          autonomy: answers.autonomy,
          preset: answers.preset,
          monthUsd: answers.monthUsd,
          ...(answers.tickets === "git" && { tracker: "git" as const }),
        }}
        onAdded={setAdded}
      />
      {added && (
        <Card className="space-y-2 p-4">
          <h2 className="font-medium">Your first ticket</h2>
          {added.tracker === "github" ? (
            <p>
              Once the pull request with factory.yaml is merged, open an issue in the repository and
              give it the label <code>nightmill</code> (create the label once, under Issues →
              Labels). Describe what you want as you would to a colleague; acceptance criteria help.
            </p>
          ) : (
            <p>
              Once the pull request with factory.yaml is merged, add a Markdown file under{" "}
              <code>.nightmill/tickets/</code> with a <code>title</code>:{" "}
              <ExternalLink href={`${DOCS}/tracker-git.html`}>how a ticket looks</ExternalLink>.
            </p>
          )}
          <p>It appears on the board within a minute, and the agent starts.</p>
        </Card>
      )}
    </>
  );
}

function Ready({
  steps,
  answers,
  done,
  onGo,
}: {
  steps: StepInfo[];
  answers: Answers;
  done: Partial<Record<OnboardingStep, boolean>>;
  onGo: (step: OnboardingStep) => void;
}) {
  const open = steps.filter(
    ({ id }) => id !== "welcome" && id !== "ready" && id !== "autonomy" && !done[id],
  );
  return (
    <>
      <p>
        {open.length === 0
          ? "Everything is set up."
          : "nightmill is ready to use. These steps are still open; each can be done later:"}
      </p>
      {open.length > 0 && (
        <ul className="space-y-1">
          {open.map(({ id, title }) => (
            <li key={id} className="flex items-center gap-2">
              <span>{title}</span>
              {answers.skipped.includes(id) && <Badge>skipped</Badge>}
              <Button variant="ghost" onClick={() => onGo(id)}>
                Do it now
              </Button>
            </li>
          ))}
        </ul>
      )}
      <h2 className="pt-2 font-medium">What happens next</h2>
      <ol className="list-decimal space-y-1 pl-5">
        <li>A ticket arrives, and appears on the board.</li>
        <li>The agent works on it in a sandbox, and opens a pull request.</li>
        <li>
          The <strong>Inbox</strong> shows what waits for you: a review, a question, a decision.
        </li>
        <li>You approve, or send it back with comments; nightmill takes them on.</li>
      </ol>
      <p className="text-muted-foreground">
        This guide stays under Admin → Setup, to open again at any time.
      </p>
    </>
  );
}
