import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { BrandMark } from "../components/brand.js";
import { Message } from "../components/message.js";
import { ModelSelect } from "../components/model-select.js";
import { PageHeader } from "../components/page-header.js";
import { Picker } from "../components/picker.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  type AgentChange,
  type AgentView,
  agentsQuery,
  changeAgent,
  type ModelAccessView,
  modelAccessQuery,
  policiesQuery,
  removeAgent,
  sessionQuery,
} from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { SettingInFile } from "./new-project.js";

type Harness = AgentChange["plugin"];

/** The agent harnesses nightmill brings: the program that runs a model in the sandbox. */
const HARNESSES: Record<
  Harness,
  { label: string; models: string; brand?: string; initials?: string; name: string }
> = {
  "claude-code": {
    label: "Claude Code",
    models: "Claude models: Anthropic API, Claude subscription, Bedrock or Vertex AI.",
    brand: "claude",
    name: "claude",
  },
  opencode: {
    label: "OpenCode",
    models: "Models of every provider: OpenAI, your own such as Ollama, and Anthropic.",
    initials: "OC",
    name: "opencode",
  },
  codex: {
    label: "Codex",
    models: "OpenAI's models, and others served with the Responses API.",
    initials: "AI",
    name: "codex",
  },
  "gemini-cli": {
    label: "Gemini CLI",
    models: "Google's Gemini models on Vertex AI.",
    brand: "google",
    name: "gemini",
  },
  custom: {
    label: "Your own image",
    models: "Any agent, in an image that keeps to nightmill's agent contract.",
    initials: "+",
    name: "agent",
  },
};

const harnessOf = (plugin: string) => HARNESSES[plugin as Harness];

type Credential = "api-key" | "oauth";

const CREDENTIALS: Record<Credential, { title: string; text: string }> = {
  "api-key": { title: "Anthropic API key", text: "Paid per use." },
  oauth: { title: "Claude subscription", text: "A Pro or Max plan." },
};

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The kinds of providers Claude Code runs itself; the others need OpenCode. */
const CLAUDE_KINDS = new Set(["anthropic", "bedrock", "vertex"]);

/**
 * What the egress proxy has for Claude Code to sign in with: an Anthropic API
 * key, a Claude subscription, or both. Bedrock and Vertex need neither.
 */
function claudeAccess(view: ModelAccessView): Credential[] {
  const found = new Set<Credential>();
  for (const [provider, credential] of Object.entries(view.credentials)) {
    if (credential.source === "missing") continue;
    const managed = view.managed?.[provider];
    if (managed !== undefined) {
      if (managed.kind === "anthropic") found.add(managed.credential ?? "api-key");
    } else if (credential.name.endsWith("_oauth_token")) found.add("oauth");
    else if (provider === "anthropic") found.add("api-key");
  }
  return (["api-key", "oauth"] as const).filter((credential) => found.has(credential));
}

/** The providers whose models Claude Code cannot run, such as OpenAI or your own. */
function otherProviders(view: ModelAccessView): string[] {
  const names = new Set([...Object.keys(view.credentials), ...Object.keys(view.managed ?? {})]);
  return [...names]
    .filter((name) => {
      const kind = view.managed?.[name]?.kind;
      return kind === undefined
        ? !CLAUDE_KINDS.has(name) && name !== "claude"
        : !CLAUDE_KINDS.has(kind);
    })
    .sort();
}

/** Every provider set up under Model access, for a custom agent to speak. */
function allProviders(view: ModelAccessView): string[] {
  const names = new Set([...Object.keys(view.credentials), ...Object.keys(view.managed ?? {})]);
  return [...names].filter((name) => view.credentials[name]?.source !== "missing").sort();
}

/** The providers on Vertex AI, whose Google models Gemini CLI runs. */
function vertexProviders(view: ModelAccessView): string[] {
  const names = new Set([...Object.keys(view.credentials), ...Object.keys(view.managed ?? {})]);
  return [...names]
    .filter((name) => (view.managed?.[name]?.kind ?? name) === "vertex")
    .filter((name) => view.credentials[name]?.source !== "missing")
    .sort();
}

/** A name for a new agent that is free: `developer` first, then after its harness. */
function suggestName(harness: Harness, taken: readonly string[]): string {
  if (!taken.includes("developer")) return "developer";
  const base = HARNESSES[harness].name;
  if (!taken.includes(base)) return base;
  let number = 2;
  while (taken.includes(`${base}-${number}`)) number++;
  return `${base}-${number}`;
}

/**
 * The company's coding agents: which harness each runs with, how it signs in,
 * and which projects work with it. A project's factory.yaml names them under `agent`.
 */
export function AgentsPage() {
  const { data: session } = useQuery(sessionQuery);
  const agents = useQuery({ ...agentsQuery, enabled: session?.role === "admin" });
  const [adding, setAdding] = useState(false);
  const [saved, setSaved] = useState<string>();
  if (session?.role !== "admin") {
    return <Message>Only an administrator can change the agents.</Message>;
  }
  const view = agents.data;
  return (
    <>
      <PageHeader
        title="Agents"
        description="The coding agents your projects work with, and how each reaches its models. A project picks one of them for each stage."
        docs="deployment.md#what-an-agent-is"
      />
      <p className="-mt-2 mb-6 max-w-3xl text-muted-foreground text-sm">
        Each runs with an <em>agent harness</em>: the program that runs the model in the sandbox,
        reads and changes the code, and runs commands. Which models they may use is set under
        Models.
      </p>
      {agents.isError && <Message error>Cannot load the agents: {agents.error.message}</Message>}
      {saved && (
        <p role="status" className="mb-4 text-sm">
          {saved} nightmill restarts to apply it.
        </p>
      )}
      {view && (
        <div className="space-y-4">
          {view.source === "file" && (
            <Card className="max-w-2xl p-4 text-sm">
              <SettingInFile setting="agents">
                Your <code>nightmill.yaml</code> is configuration as code (
                <code>settings.fromFile</code>) and sets the agents, so they are changed there. To
                change them here instead, move them into nightmill once:
              </SettingInFile>
            </Card>
          )}
          {view.agents.length === 0 && <p>No agent yet.</p>}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {view.agents.map((agent) => (
              <AgentCard
                key={agent.name}
                agent={agent}
                changeable={view.changeable}
                missingImages={view.missingImages ?? []}
                version={view.versions?.[agent.plugin]}
                last={view.agents.length === 1}
                onSaved={setSaved}
              />
            ))}
            {view.changeable && !adding && (
              <button
                id="add-agent"
                type="button"
                onClick={() => {
                  setSaved(undefined);
                  setAdding(true);
                }}
                className="flex min-h-28 items-center justify-center rounded-md border border-dashed p-4 text-muted-foreground text-sm hover:bg-muted hover:text-foreground"
              >
                + Add an agent
              </button>
            )}
          </div>
          {view.changeable && adding && (
            <Card id="add-agent" className="max-w-3xl p-4 text-sm">
              <h2 className="mb-2 font-medium text-base">A new agent</h2>
              <AgentForm
                taken={view.agents.map((agent) => agent.name)}
                missingImages={view.missingImages ?? []}
                onDone={(done) => {
                  setAdding(false);
                  if (done) setSaved(done);
                }}
              />
            </Card>
          )}
        </div>
      )}
    </>
  );
}

function AgentCard({
  agent,
  changeable,
  missingImages,
  version,
  last,
  onSaved,
}: {
  agent: AgentView;
  changeable: boolean;
  missingImages: string[];
  /** Its harness's version in the image. */
  version: string | undefined;
  last: boolean;
  onSaved: (saved: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeAgent(agent.name),
    onSuccess: async () => {
      onSaved(`${agent.name} removed.`);
      await client.invalidateQueries({ queryKey: agentsQuery.queryKey });
    },
  });
  const harness = harnessOf(agent.plugin);
  // Why it cannot go, if it cannot.
  const kept =
    agent.projects.length > 0
      ? `${agent.projects.join(", ")} ${agent.projects.length === 1 ? "works" : "work"} with it`
      : last
        ? "nightmill needs at least one agent"
        : undefined;

  return (
    <Card
      id={`agent-${agent.name}`}
      aria-labelledby={`agent-${agent.name}-title`}
      role="region"
      className={editing ? "p-4 text-sm md:col-span-full" : "flex flex-col p-4 text-sm"}
    >
      <div className="flex items-start gap-3">
        <BrandMark brand={harness?.brand} initials={harness?.initials} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <h2 id={`agent-${agent.name}-title`} className="font-medium text-base">
            {agent.name}
          </h2>
          {harness && version && (
            <p className="text-muted-foreground text-xs">
              {harness.label} {version}
            </p>
          )}
        </div>
      </div>
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {remove.error.message}
        </p>
      )}
      {editing ? (
        <AgentForm
          agent={agent}
          taken={[]}
          missingImages={missingImages}
          onDone={(done) => {
            setEditing(false);
            if (done) onSaved(done);
          }}
        />
      ) : (
        <>
          <dl className="mt-3 grid flex-1 grid-cols-[7rem_1fr] content-start gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Agent harness</dt>
            <dd>{harness?.label ?? agent.plugin}</dd>
            {agent.custom && (
              <>
                <dt className="text-muted-foreground">Image</dt>
                <dd className="break-all font-mono text-xs" title={agent.custom.image}>
                  {agent.custom.image}
                </dd>
                <dt className="text-muted-foreground">Starts</dt>
                <dd>
                  <code>
                    {(agent.custom.command.length > 0
                      ? agent.custom.command
                      : ["nightmill-agent"]
                    ).join(" ")}
                  </code>
                </dd>
                <dt className="text-muted-foreground">Models of</dt>
                <dd>{agent.custom.providers.join(", ")}</dd>
              </>
            )}
            {agent.credential && (
              <>
                <dt className="text-muted-foreground">Signs in with</dt>
                <dd>{CREDENTIALS[agent.credential].title}</dd>
              </>
            )}
            {agent.plugin === "claude-code" && (
              <>
                <dt className="text-muted-foreground">Other models</dt>
                <dd>
                  {agent.otherModels
                    ? `run with ${harnessOf(agent.otherModels)?.label ?? agent.otherModels}`
                    : "not run: Claude models only"}
                </dd>
                <dt className="text-muted-foreground">Per run</dt>
                <dd>
                  {agent.maxBudgetUsd === null
                    ? "no limit of its own"
                    : `stops at $${agent.maxBudgetUsd}`}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Model</dt>
            <dd>{agent.model ?? "the project's default"}</dd>
            {agent.instructions !== null && (
              <>
                <dt className="text-muted-foreground">Instructions</dt>
                <dd className="line-clamp-2" title={agent.instructions}>
                  {agent.instructions}
                </dd>
              </>
            )}
            {(agent.mcp.length > 0 || agent.skills.length > 0) && (
              <>
                <dt className="text-muted-foreground">Always has</dt>
                <dd>
                  {[
                    ...agent.mcp.map((server) => `MCP ${server}`),
                    ...agent.skills.map((skill) => `skill ${skill}`),
                  ].join(", ")}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">At once</dt>
            <dd>
              {agent.maxRuns === null ? "no limit of its own" : `at most ${agent.maxRuns} runs`}
            </dd>
            <dt className="text-muted-foreground">Projects</dt>
            <dd>{agent.projects.length > 0 ? agent.projects.join(", ") : "none yet"}</dd>
            {agent.settings.length > 0 && (
              <>
                <dt className="text-muted-foreground">Also set</dt>
                <dd>
                  {agent.settings.map((setting) => (
                    <code key={setting} className="mr-2">
                      {setting}
                    </code>
                  ))}
                  <span className="text-muted-foreground">(under Settings)</span>
                </dd>
              </>
            )}
          </dl>
          {changeable && (
            <div className="mt-3 flex gap-2">
              <Button variant="outline" onClick={() => setEditing(true)}>
                Change
              </Button>
              <Button
                variant="ghost"
                disabled={kept !== undefined || remove.isPending}
                title={kept}
                onClick={() => {
                  if (window.confirm(`Remove the agent ${agent.name}?`)) remove.mutate();
                }}
              >
                Remove
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/** A custom agent's image, what starts it, and the providers whose models it runs. */
function CustomFields({
  id,
  agent,
  providers,
  docs,
}: {
  id: (field: string) => string;
  agent: AgentView | undefined;
  providers: string[];
  docs: string;
}) {
  const custom = agent?.custom ?? undefined;
  const unknown = (custom?.providers ?? []).filter((each) => !providers.includes(each));
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 font-medium">Its image</legend>
      <p className="text-muted-foreground">
        Any program in an image built on nightmill's agent base image, or any other, that reads the
        run's task and writes nightmill's events, as{" "}
        <a href={docs} target="_blank" rel="noreferrer" className="text-primary underline">
          the agent contract
        </a>{" "}
        says. It runs in the same sandbox as every agent: no credentials, and the network only
        through the egress proxy.
      </p>
      <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
        <label htmlFor={id("image")} className="pt-2">
          Image
        </label>
        <div>
          <Input
            id={id("image")}
            name="image"
            defaultValue={custom?.image ?? ""}
            placeholder="registry.example.com/agents/my-agent@sha256:…"
            aria-describedby={id("image-hint")}
            autoComplete="off"
            required
            className="font-mono"
          />
          <p id={id("image-hint")} className="mt-1 text-muted-foreground text-xs">
            Named with its digest, so that every run gets exactly this image. nightmill pulls it
            from its registry the first time.
          </p>
        </div>
        <label htmlFor={id("command")} className="pt-2">
          Command
        </label>
        <div>
          <Input
            id={id("command")}
            name="command"
            defaultValue={custom?.command.join(" ") ?? ""}
            placeholder="nightmill-agent"
            aria-describedby={id("command-hint")}
            autoComplete="off"
            className="font-mono"
          />
          <p id={id("command-hint")} className="mt-1 text-muted-foreground text-xs">
            What starts it in the image, its words separated by spaces. Empty:{" "}
            <code>nightmill-agent</code>.
          </p>
        </div>
      </div>
      <fieldset className="space-y-1">
        <legend className="mb-1">Runs the models of</legend>
        {providers.length > 0 ? (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {providers.map((provider) => (
              <label key={provider} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name={`provider-${provider}`}
                  defaultChecked={custom?.providers.includes(provider) ?? false}
                />
                {provider}
              </label>
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground">No provider is set up under Model access yet.</p>
        )}
        <div className="grid items-center gap-2 pt-1 sm:grid-cols-[10rem_1fr]">
          <label htmlFor={id("otherProviders")} className="text-muted-foreground">
            Others
          </label>
          <Input
            id={id("otherProviders")}
            name="otherProviders"
            defaultValue={unknown.join(" ")}
            placeholder="such as openai"
            autoComplete="off"
          />
        </div>
        <p className="text-muted-foreground text-xs">
          The providers whose API it speaks. A run gets their address at the egress proxy, which
          adds the credential.
        </p>
      </fieldset>
    </fieldset>
  );
}

/**
 * Adds an agent, or changes one: its harness and, for Claude Code, how it
 * signs in, whether other models run with OpenCode, and a limit per run.
 */
function AgentForm({
  agent,
  taken,
  missingImages,
  onDone,
}: {
  agent?: AgentView;
  taken: string[];
  /** Harnesses whose image the deployment has not built yet. */
  missingImages: string[];
  onDone: (saved: string | undefined) => void;
}) {
  const client = useQueryClient();
  const access = useQuery(modelAccessQuery).data;
  const policies = useQuery(policiesQuery).data;
  const [plugin, setPlugin] = useState<Harness>(
    (agent?.plugin as Harness | undefined) ?? "claude-code",
  );
  const [name, setName] = useState(agent?.name ?? suggestName("claude-code", taken));
  const [named, setNamed] = useState(agent !== undefined);
  const available = access === undefined ? undefined : claudeAccess(access);
  const others = access === undefined ? [] : otherProviders(access);
  const vertex = access === undefined ? undefined : vertexProviders(access);
  const [credential, setCredential] = useState<Credential | undefined>(
    agent?.credential ?? undefined,
  );
  const [otherModels, setOtherModels] = useState<boolean | undefined>(
    agent ? agent.otherModels !== null : undefined,
  );
  const [problem, setProblem] = useState<string>();
  const providers = access === undefined ? [] : allProviders(access);
  const docs = useDocs();
  const save = useMutation({
    mutationFn: ({ name: saved, change }: { name: string; change: AgentChange }) =>
      changeAgent(saved, change),
    onSuccess: async (_, { name: saved }) => {
      onDone(`${saved} ${agent ? "changed" : "added"}.`);
      await client.invalidateQueries({ queryKey: agentsQuery.queryKey });
    },
  });
  const id = (field: string) => `agent-${agent?.name ?? "new"}-${field}`;
  // The one there is, unless it was chosen otherwise; an API key where there is none.
  const signsIn: Credential =
    credential ?? (available?.length === 1 ? (available[0] as Credential) : "api-key");
  // Other models run with OpenCode by default where there are providers that need it.
  const passesOn = otherModels ?? others.length > 0;
  const choose = (chosen: Harness) => {
    setPlugin(chosen);
    if (!named) setName(suggestName(chosen, taken));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!NAME.test(trimmed)) {
      setProblem("Use lower case letters, digits and single dashes, such as code-review.");
      return;
    }
    if (taken.includes(trimmed)) {
      setProblem(`There is an agent ${trimmed} already.`);
      return;
    }
    setProblem(undefined);
    const data = new FormData(event.currentTarget);
    const text = (field: string) => String(data.get(field) ?? "").trim();
    const chosen = (kind: "mcp" | "skill", names: string[]) =>
      names.filter((each) => data.get(`${kind}-${each}`) === "on");
    const shared = {
      model: text("model") || null,
      maxRuns: text("maxRuns") === "" ? null : Number(text("maxRuns")),
      instructions: text("instructions") || null,
      // Only what the page could show: before the policies are there, they stay.
      ...(policies !== undefined && {
        mcp: chosen("mcp", policies.mcp),
        skills: chosen(
          "skill",
          policies.skills.map(({ name }) => name),
        ),
      }),
    };
    if (plugin === "custom") {
      const speaks = [
        ...new Set([
          ...providers.filter((each) => data.get(`provider-${each}`) === "on"),
          ...text("otherProviders")
            .split(/[\s,]+/)
            .filter(Boolean),
        ]),
      ];
      if (speaks.length === 0) {
        setProblem("Choose the providers whose models it runs.");
        return;
      }
      save.mutate({
        name: trimmed,
        change: {
          plugin,
          ...shared,
          image: text("image"),
          command: text("command").split(/\s+/).filter(Boolean),
          providers: speaks,
        },
      });
      return;
    }
    if (plugin !== "claude-code") {
      save.mutate({ name: trimmed, change: { plugin, ...shared } });
      return;
    }
    const budget = text("maxBudgetUsd");
    save.mutate({
      name: trimmed,
      change: {
        plugin: "claude-code",
        ...shared,
        credential: signsIn,
        maxBudgetUsd: budget === "" ? null : Number(budget),
        otherModels: passesOn,
      },
    });
  };
  // A choice only where there is one: both set up, or what it has is not set up.
  const credentialChoice =
    available === undefined ||
    available.length > 1 ||
    (agent?.credential != null && available.length > 0 && !available.includes(agent.credential));

  return (
    <form onSubmit={submit} className="mt-3 max-w-3xl space-y-5">
      <Picker
        legend="Agent harness"
        multiple={false}
        chosen={[plugin]}
        onChange={(chosen) => {
          const [first] = chosen;
          if (first !== undefined) choose(first);
        }}
        options={(Object.keys(HARNESSES) as Harness[]).map((value) => ({
          id: value,
          title: HARNESSES[value].label,
          text: `${HARNESSES[value].models}${missingImages.includes(value) ? " setup.sh fetches its image." : ""}`,
          brand: HARNESSES[value].brand,
          initials: HARNESSES[value].initials,
        }))}
      />

      {!agent && (
        <div className="grid items-center gap-2 sm:grid-cols-[10rem_1fr]">
          <label htmlFor={id("name")}>Name</label>
          <div>
            <Input
              id={id("name")}
              name="name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setNamed(true);
              }}
              autoComplete="off"
              required
            />
            <p className="mt-1 text-muted-foreground text-xs">
              How a project's <code>factory.yaml</code> names it, as{" "}
              <code>agent: {name || "…"}</code>.
            </p>
          </div>
        </div>
      )}

      {plugin === "claude-code" ? (
        <>
          <fieldset className="space-y-2">
            <legend className="mb-1 font-medium">Signs in with</legend>
            {credentialChoice ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {(["api-key", "oauth"] as const).map((value) => (
                  <label
                    key={value}
                    className={`flex cursor-pointer gap-3 rounded-md border p-3 hover:bg-muted ${signsIn === value ? "border-primary" : ""}`}
                  >
                    <input
                      type="radio"
                      name="credential"
                      value={value}
                      checked={signsIn === value}
                      onChange={() => setCredential(value)}
                    />
                    <span>
                      <span className="block font-medium">{CREDENTIALS[value].title}</span>
                      <span className="block text-muted-foreground text-xs">
                        {CREDENTIALS[value].text}
                        {available !== undefined &&
                          !available.includes(value) &&
                          " Not set up yet."}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            ) : available?.length === 1 ? (
              <p>
                {CREDENTIALS[signsIn].title}
                <span className="text-muted-foreground">
                  : the one set up under Models → Model access.
                </span>
              </p>
            ) : (
              <p className="text-muted-foreground">
                Neither an Anthropic API key nor a Claude subscription is set up under Models →
                Model access. On Amazon Bedrock or Vertex AI it needs neither; otherwise add one
                there, and this agent signs in with it.
              </p>
            )}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="mb-1 font-medium">Models other than Claude</legend>
            <p className="text-muted-foreground">
              Claude Code runs only Claude models. If a project picks another model, such as
              OpenAI's GPT or one you run yourself with Ollama, this agent can hand those runs to
              the OpenCode harness. Its Claude models stay with Claude Code.
              {others.length > 0 &&
                ` Set up under Model access: ${others.join(", ")}, whose models need it.`}
            </p>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                name="otherModels"
                checked={passesOn}
                onChange={(event) => setOtherModels(event.target.checked)}
              />
              Run other models with OpenCode
            </label>
            {!passesOn && (
              <p className="text-muted-foreground text-xs">
                A stage with this agent and a model that is not Claude then fails, saying so.
              </p>
            )}
          </fieldset>

          <details className="rounded-md border px-3 py-2" open={agent?.maxBudgetUsd != null}>
            <summary className="cursor-pointer">Limit per run (optional)</summary>
            <div className="mt-2 grid items-center gap-2 sm:grid-cols-[10rem_1fr]">
              <label htmlFor={id("budget")}>Stops a run at (USD)</label>
              <Input
                id={id("budget")}
                name="maxBudgetUsd"
                type="number"
                min="0.01"
                step="0.01"
                defaultValue={agent?.maxBudgetUsd ?? ""}
                placeholder="no limit of its own; the project's budget counts"
              />
            </div>
          </details>
        </>
      ) : plugin === "custom" ? (
        <CustomFields id={id} agent={agent} providers={providers} docs={docs("custom-agents.md")} />
      ) : (
        <>
          <p className="text-muted-foreground">
            {HARNESSES[plugin].label} needs nothing more: the egress proxy holds the credentials of
            the providers set up under Model access, and the project's budget counts.
          </p>
          {plugin === "gemini-cli" && (
            <p className="text-muted-foreground">
              It runs Google's models on Vertex AI, named in <code>factory.yaml</code> as{" "}
              <code>{vertex?.[0] ?? "vertex"}/google/gemini-2.5-pro</code>.
              {vertex !== undefined &&
                vertex.length === 0 &&
                " Vertex AI is not set up under Model access yet."}
            </p>
          )}
        </>
      )}
      <fieldset className="space-y-3">
        <legend className="mb-1 font-medium">What it is</legend>
        <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
          <label htmlFor={id("instructions")} className="pt-2">
            Instructions
          </label>
          <div>
            <textarea
              id={id("instructions")}
              name="instructions"
              rows={5}
              maxLength={20_000}
              defaultValue={agent?.instructions ?? ""}
              placeholder="Such as: You review changes for security. You look for …"
              aria-describedby={id("instructions-hint")}
              className="w-full rounded-md border bg-card px-3 py-2 font-mono text-sm"
            />
            <p id={id("instructions-hint")} className="mt-1 text-muted-foreground text-xs">
              In Markdown: what it is for and how it works. It reads them first in each run; the
              stage's prompt only adds to them.
            </p>
          </div>
        </div>
        {policies !== undefined && (
          <>
            <PoliciesChoice
              legend="MCP servers it always has"
              kind="mcp"
              names={policies.mcp}
              chosen={agent?.mcp ?? []}
              none="The policies have no MCP servers for all projects yet."
            />
            <PoliciesChoice
              legend="Skills it always has"
              kind="skill"
              names={policies.skills.map(({ name }) => name)}
              chosen={agent?.skills ?? []}
              none="The policies have no skills for all projects yet."
            />
            <p className="text-muted-foreground text-xs">
              From the company's policies, beside what a project's stages add. A project group's are
              only for its projects.
            </p>
          </>
        )}
        <div className="grid items-center gap-2 sm:grid-cols-[10rem_1fr]">
          <label htmlFor={id("model")}>Model</label>
          <div>
            <ModelSelect
              id={id("model")}
              name="model"
              defaultValue={agent?.model ?? ""}
              empty="The project's default"
              aria-describedby={id("model-hint")}
            />
            <p id={id("model-hint")} className="mt-1 text-muted-foreground text-xs">
              For its stages whose <code>factory.yaml</code> names no model of their own. The models
              a project may use still limit it.
            </p>
          </div>
        </div>
        <div className="grid items-center gap-2 sm:grid-cols-[10rem_1fr]">
          <label htmlFor={id("maxRuns")}>At most at once</label>
          <div>
            <Input
              id={id("maxRuns")}
              name="maxRuns"
              type="number"
              min={1}
              max={100}
              defaultValue={agent?.maxRuns ?? ""}
              placeholder="no limit of its own"
              aria-describedby={id("maxRuns-hint")}
              className="w-40"
            />
            <p id={id("maxRuns-hint")} className="mt-1 text-muted-foreground text-xs">
              Its runs in all projects together, such as for a subscription's rate limits. More
              wait, and start once one is free.
            </p>
          </div>
        </div>
      </fieldset>
      {missingImages.includes(plugin) && agent?.plugin !== plugin && (
        <p className="text-muted-foreground">
          This deployment has no image for {HARNESSES[plugin].label} yet. After saving, run{" "}
          <code>./setup.sh</code> in <code>deploy/</code> again: it fetches the image once an agent
          uses it. In Kubernetes, set its image in the chart's values.
        </p>
      )}
      {agent && agent.plugin !== plugin && agent.settings.length > 0 && (
        <p className="text-muted-foreground">
          Its other settings ({agent.settings.join(", ")}) are for{" "}
          {harnessOf(agent.plugin)?.label ?? agent.plugin} and go.
        </p>
      )}
      {(problem ?? (save.isError && save.error.message)) && (
        <p role="alert" className="text-destructive">
          {problem ?? save.error?.message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving…" : agent ? "Save" : "Add"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone(undefined)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function PoliciesChoice({
  legend,
  kind,
  names,
  chosen,
  none,
}: {
  legend: string;
  kind: "mcp" | "skill";
  names: string[];
  chosen: string[];
  none: string;
}) {
  return (
    <fieldset className="grid gap-2 sm:grid-cols-[10rem_1fr]">
      <legend className="float-left sm:w-40">{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {names.length === 0 ? (
          <span className="text-muted-foreground">{none}</span>
        ) : (
          names.map((name) => (
            <label key={name} className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                name={`${kind}-${name}`}
                defaultChecked={chosen.includes(name)}
              />
              {name}
            </label>
          ))
        )}
      </div>
    </fieldset>
  );
}
