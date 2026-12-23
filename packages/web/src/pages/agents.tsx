import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  type AgentChange,
  type AgentView,
  agentsQuery,
  changeAgent,
  removeAgent,
  sessionQuery,
} from "../lib/api.js";
import { SettingInFile } from "./new-project.js";

const RUNTIMES: Record<string, { label: string; means: string }> = {
  "claude-code": {
    label: "Claude Code",
    means: "Anthropic's models, also on Bedrock and Vertex",
  },
  opencode: {
    label: "OpenCode",
    means: "every provider: OpenAI, OpenAI-compatible ones such as Ollama, and Anthropic",
  },
  codex: {
    label: "Codex",
    means: "OpenAI's models, and others served with the Responses API",
  },
};

const CREDENTIALS = { "api-key": "an API key", oauth: "a Claude subscription" } as const;

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * The company's coding agents: which runtime each is, its limits, and which
 * projects work with it. A project's factory.yaml names them under `agent`.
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
      <title>Agents · nightmill</title>
      <h1 className="font-semibold text-xl">Agents</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        The coding agents your projects may work with. A project's <code>factory.yaml</code> names
        one for each stage; only these can be named. Which models they may use is set under Library
        → Models.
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
          {view.agents.map((agent) => (
            <AgentCard
              key={agent.name}
              agent={agent}
              changeable={view.changeable}
              missingImages={view.missingImages ?? []}
              last={view.agents.length === 1}
              onSaved={setSaved}
            />
          ))}
          {view.changeable &&
            (adding ? (
              <Card className="p-4 text-sm">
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
            ) : (
              <Button
                variant="outline"
                onClick={() => {
                  setSaved(undefined);
                  setAdding(true);
                }}
              >
                Add an agent
              </Button>
            ))}
        </div>
      )}
    </>
  );
}

function AgentCard({
  agent,
  changeable,
  missingImages,
  last,
  onSaved,
}: {
  agent: AgentView;
  changeable: boolean;
  missingImages: string[];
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
  const runtime = RUNTIMES[agent.plugin];
  // Why it cannot go, if it cannot.
  const kept =
    agent.projects.length > 0
      ? `${agent.projects.join(", ")} ${agent.projects.length === 1 ? "works" : "work"} with it`
      : last
        ? "nightmill needs at least one agent"
        : undefined;

  return (
    <Card aria-labelledby={`agent-${agent.name}`} role="region" className="p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={`agent-${agent.name}`} className="font-medium text-base">
          {agent.name}
        </h2>
        {changeable && !editing && (
          <div className="flex gap-2">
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
        <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
          <dt className="text-muted-foreground">Runs with</dt>
          <dd>
            {runtime ? `${runtime.label}: ${runtime.means}` : agent.plugin}
            {agent.otherModels &&
              `; other models with ${RUNTIMES[agent.otherModels]?.label ?? agent.otherModels}`}
          </dd>
          {agent.credential && (
            <>
              <dt className="text-muted-foreground">Signs in with</dt>
              <dd>{CREDENTIALS[agent.credential]}</dd>
            </>
          )}
          {agent.plugin === "claude-code" && (
            <>
              <dt className="text-muted-foreground">Per run</dt>
              <dd>
                {agent.maxBudgetUsd === null
                  ? "no limit of its own; the project's budget counts"
                  : `stops at $${agent.maxBudgetUsd}`}
              </dd>
            </>
          )}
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
      )}
    </Card>
  );
}

/** Adds an agent, or changes one: its runtime and, for Claude Code, its limits. */
function AgentForm({
  agent,
  taken,
  missingImages,
  onDone,
}: {
  agent?: AgentView;
  taken: string[];
  /** Runtimes whose image the deployment has not built yet. */
  missingImages: string[];
  onDone: (saved: string | undefined) => void;
}) {
  const client = useQueryClient();
  const [plugin, setPlugin] = useState(agent?.plugin ?? "claude-code");
  const [problem, setProblem] = useState<string>();
  const save = useMutation({
    mutationFn: ({ name, change }: { name: string; change: AgentChange }) =>
      changeAgent(name, change),
    onSuccess: async (_, { name }) => {
      onDone(`${name} ${agent ? "changed" : "added"}.`);
      await client.invalidateQueries({ queryKey: agentsQuery.queryKey });
    },
  });
  const id = (field: string) => `agent-${agent?.name ?? "new"}-${field}`;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = agent?.name ?? String(data.get("name") ?? "").trim();
    if (!NAME.test(name)) {
      setProblem("Use lower case letters, digits and single dashes, such as code-review.");
      return;
    }
    if (taken.includes(name)) {
      setProblem(`There is an agent ${name} already.`);
      return;
    }
    setProblem(undefined);
    if (plugin !== "claude-code") {
      save.mutate({ name, change: { plugin: plugin as AgentChange["plugin"] } });
      return;
    }
    const budget = String(data.get("maxBudgetUsd") ?? "").trim();
    save.mutate({
      name,
      change: {
        plugin: "claude-code",
        credential: data.get("credential") === "oauth" ? "oauth" : "api-key",
        maxBudgetUsd: budget === "" ? null : Number(budget),
        otherModels: data.get("otherModels") === "on",
      },
    });
  };
  const row = "grid items-center gap-2 sm:grid-cols-[12rem_1fr]";

  return (
    <form onSubmit={submit} className="mt-3 max-w-2xl space-y-3">
      {!agent && (
        <div className={row}>
          <label htmlFor={id("name")}>Name</label>
          <Input id={id("name")} name="name" placeholder="developer" autoComplete="off" required />
        </div>
      )}
      <div className={row}>
        <label htmlFor={id("plugin")}>Runs with</label>
        <select
          id={id("plugin")}
          value={plugin}
          onChange={(event) => setPlugin(event.target.value)}
          className="rounded-md border bg-card px-2 py-1"
        >
          {Object.entries(RUNTIMES).map(([value, { label, means }]) => (
            <option key={value} value={value}>
              {label}: {means}
              {missingImages.includes(value) ? " (its image is built by setup.sh)" : ""}
            </option>
          ))}
        </select>
      </div>
      {plugin === "claude-code" ? (
        <>
          <div className={row}>
            <label htmlFor={id("credential")}>Signs in with</label>
            <select
              id={id("credential")}
              name="credential"
              defaultValue={agent?.credential ?? "api-key"}
              className="rounded-md border bg-card px-2 py-1"
            >
              <option value="api-key">{CREDENTIALS["api-key"]}</option>
              <option value="oauth">{CREDENTIALS.oauth}</option>
            </select>
          </div>
          <div className={row}>
            <label htmlFor={id("budget")}>Stops a run at (USD)</label>
            <Input
              id={id("budget")}
              name="maxBudgetUsd"
              type="number"
              min="0.01"
              step="0.01"
              defaultValue={agent?.maxBudgetUsd ?? ""}
              placeholder="no limit of its own"
            />
          </div>
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              name="otherModels"
              defaultChecked={agent ? agent.otherModels !== null : false}
            />
            Runs other models, such as OpenAI's or your own, with OpenCode
          </label>
        </>
      ) : (
        <p className="text-muted-foreground">
          {RUNTIMES[plugin]?.label ?? plugin} has no limits of its own: the egress proxy holds the
          credentials, and the project's budget counts.
        </p>
      )}
      {missingImages.includes(plugin) && agent?.plugin !== plugin && (
        <p className="text-muted-foreground">
          This deployment has no image for {RUNTIMES[plugin]?.label ?? plugin} yet. After saving,
          run <code>./setup.sh</code> in <code>deploy/</code> again: it builds the image once an
          agent uses it. In Kubernetes, set its image in the chart's values.
        </p>
      )}
      {agent && agent.plugin !== plugin && agent.settings.length > 0 && (
        <p className="text-muted-foreground">
          Its other settings ({agent.settings.join(", ")}) are for {RUNTIMES[agent.plugin]?.label}{" "}
          and go.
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
