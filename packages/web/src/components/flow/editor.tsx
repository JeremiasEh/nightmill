import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useId, useState } from "react";
import { parse, stringify } from "yaml";
import type { FlowCheckView } from "../../lib/api.js";
import {
  addStage,
  connect,
  edgesOf,
  endKey,
  type FlowDraft,
  freeName,
  removeEdge,
  removeStage,
  renameStage,
  STAGE_NAME,
  setEdge,
  setStage,
  whenWords,
} from "../../lib/flow-model.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Textarea } from "../ui/textarea.js";
import type { Chosen } from "./canvas.js";
import { stageOf, yamlOf } from "./shown.js";

// Loaded with the editor only: React Flow is not needed elsewhere.
const Canvas = lazy(() => import("./canvas.js"));

/** The kinds of stage to add, with what each is written as. */
const KINDS = {
  agent: { label: "An agent does the work", name: "build" },
  verify: { label: "An agent verifies the work", name: "verify" },
  tests: { label: "Tests", name: "tests" },
  review: { label: "An agent reviews the work", name: "review" },
  approval: { label: "A person approves", name: "approval" },
  risk: { label: "nightmill rates the risk", name: "risk" },
  check: { label: "An image checks the change", name: "check" },
  external: { label: "Another system approves", name: "external" },
  merge: { label: "Merge", name: "merge" },
  notify: { label: "Tell people", name: "notify" },
} as const;
type Kind = keyof typeof KINDS;

/** Whom an `external` stage asks. */
const SYSTEMS = {
  webhook: "An address, signed both ways",
  pipeline: "The repository's CI/CD, with its environment's reviewers",
  jira: "An issue in Jira",
  servicenow: "A change request in ServiceNow",
} as const;
type System = keyof typeof SYSTEMS;

interface AddFields {
  agent: string;
  suites: string;
  to: string;
  image: string;
  url: string;
  secret: string;
  system: System;
  workflow: string;
  environment: string;
  account: string;
  project: string;
  approved: string;
  rejected: string;
  /** How many different people approve an `approval` stage. */
  approvals: number;
}

/** An `external` stage as the add form writes it. */
function externalFor(fields: AddFields, list: (text: string) => string[]) {
  const url = fields.url.trim();
  const secret = fields.secret.trim();
  const account = fields.account.trim();
  switch (fields.system) {
    case "pipeline": {
      const workflow = fields.workflow.trim();
      const environment = fields.environment.trim();
      return {
        kind: "external",
        pipeline: {
          ...(workflow !== "" && { workflow }),
          ...(environment !== "" && { inputs: { environment } }),
        },
      };
    }
    case "jira":
      return {
        kind: "external",
        secret,
        jira: {
          url,
          ...(account !== "" && { email: account }),
          project: fields.project.trim().toUpperCase(),
          approved: list(fields.approved),
          rejected: list(fields.rejected),
        },
      };
    case "servicenow":
      return {
        kind: "external",
        secret,
        servicenow: { url, ...(account !== "" && { user: account }) },
      };
    default:
      return { kind: "external", url, secret };
  }
}

/** The stage a choice of the add form writes, such as `{ uses: org://pci }`. */
function stageFor(what: string, fields: AddFields) {
  const list = (text: string) =>
    text
      .split(/[\s,]+/)
      .map((each) => each.trim())
      .filter(Boolean);
  if (what.startsWith("org://")) return { uses: what };
  // nightmill's checks bring their image; its reviews are done by an agent.
  if (what.startsWith("nightmill-check:")) return { uses: what.slice(16) };
  if (what.startsWith("nightmill:")) return { agent: fields.agent, uses: what.slice(10) };
  switch (what as Kind) {
    case "agent":
      return { agent: fields.agent };
    case "verify":
      return { agent: fields.agent, verifies: true };
    case "tests":
      return { suites: list(fields.suites) };
    case "notify":
      return { kind: "notify", to: list(fields.to) };
    case "approval":
      return fields.approvals > 1
        ? { kind: "approval", approvals: fields.approvals }
        : { kind: "approval" };
    case "check":
      return { kind: "check", image: fields.image.trim() };
    case "external":
      return externalFor(fields, (text) =>
        text
          .split(",")
          .map((each) => each.trim())
          .filter(Boolean),
      );
    default:
      return { kind: what };
  }
}

/** The text of the YAML view: empty for a flow without stages yet, so one can start writing. */
const textOf = (draft: FlowDraft) =>
  Object.keys(draft.stages).length === 0 && draft.edges === undefined ? "" : yamlOf(draft);

/**
 * A flow to change on a canvas, in the panel beside it, or as YAML: all three
 * show the same flow, and it is checked as projects would take it while it
 * changes.
 */
export function FlowEditor({
  value,
  onChange,
  check: checkWith,
  scope,
  library,
  builtin,
  checks = true,
  onYamlProblem,
}: {
  value: FlowDraft;
  onChange: (draft: FlowDraft) => void;
  /** How projects would take it: for the library's scope, or for one project. */
  check: (draft: FlowDraft) => Promise<FlowCheckView>;
  /** Whose rules check it, such as `policies:` or `project:shop`, to keep the answers apart. */
  scope: string;
  /** The stages of the scope's library, by name. */
  library: string[];
  /** nightmill's stages an agent can take the instructions of. */
  builtin: { name: string; title: string; kind?: "review" | "check" }[];
  /** Whether it may have `check` stages of its own: a project's file only uses the library's. */
  checks?: boolean;
  /** Why the YAML view cannot be read, or undefined once it can. */
  onYamlProblem: (problem: string | undefined) => void;
}) {
  const [chosen, setChosen] = useState<Chosen>();
  const [text, setText] = useState(() => textOf(value));
  const [writing, setWriting] = useState(false);
  const [yamlProblem, setYamlProblem] = useState<string>();
  // The YAML view follows the canvas and the panel, except while someone writes in it.
  useEffect(() => {
    if (!writing) setText(textOf(value));
  }, [value, writing]);
  const checked = useDebounced(value, 400);
  const check = useQuery({
    queryKey: ["flow-check", scope, checked],
    queryFn: () => checkWith(checked),
    enabled: Object.keys(checked.stages).length > 0,
    placeholderData: keepPreviousData,
  });
  const problems = check.data?.problems ?? [];
  const wrong = new Set(problems.flatMap(({ path }) => stageOf(path) ?? []));
  const change = (draft: FlowDraft, next?: Chosen) => {
    onChange(draft);
    setChosen(next);
  };
  const write = (typed: string) => {
    setText(typed);
    let problem: string | undefined;
    try {
      const read = parse(typed) as unknown;
      problem = readFlow(read, (draft) => onChange(draft));
    } catch (error) {
      problem = `That is no YAML yet: ${error instanceof Error ? error.message : String(error)}`;
    }
    setYamlProblem(problem);
    onYamlProblem(problem);
  };
  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Suspense fallback={<p className="text-muted-foreground text-sm">Drawing the flow…</p>}>
          <Canvas
            draft={value}
            wrong={wrong}
            chosen={chosen}
            onChoose={setChosen}
            onConnect={(from, to, on) => change(connect(value, from, to, on))}
          />
        </Suspense>
        <div className="rounded-md border border-border p-3 text-sm">
          {chosen?.type === "stage" && Object.hasOwn(value.stages, chosen.name) ? (
            <StagePanel
              key={`${chosen.name} ${JSON.stringify(value.stages[chosen.name])}`}
              draft={value}
              name={chosen.name}
              onChange={change}
              onDone={() => setChosen(undefined)}
            />
          ) : chosen?.type === "edge" &&
            edgesOf(value).some((edge) => edge.index === chosen.index) ? (
            <EdgePanel
              key={`${chosen.index} ${JSON.stringify(value.edges?.[chosen.index] ?? null)}`}
              draft={value}
              index={chosen.index}
              onChange={change}
              onDone={() => setChosen(undefined)}
            />
          ) : (
            <AddPanel
              draft={value}
              library={library}
              builtin={builtin}
              checks={checks}
              onAdd={(name, stage) => change(addStage(value, name, stage), { type: "stage", name })}
            />
          )}
        </div>
      </div>
      <p className="text-muted-foreground text-xs">
        Click a stage or an arrow to change it. Drag from a stage's amber dot to where its work goes
        once it passed, and from its red dot to where failed work goes back. Without arrows of their
        own, stages run in the order they are listed.
      </p>
      <div className="space-y-1">
        <label htmlFor="library-flow-yaml" className="block text-sm">
          Its <code>stages</code> and <code>edges</code>, as in <code>factory.yaml</code>
        </label>
        <Textarea
          id="library-flow-yaml"
          value={text}
          onChange={(event) => write(event.target.value)}
          onFocus={() => setWriting(true)}
          onBlur={() => {
            setWriting(false);
            if (yamlProblem === undefined) setText(textOf(value));
          }}
          rows={12}
          className="font-mono"
          placeholder={EXAMPLE}
          aria-describedby="library-flow-yaml-problem"
        />
        {yamlProblem && (
          <p id="library-flow-yaml-problem" className="text-warning text-sm">
            {yamlProblem}
          </p>
        )}
      </div>
      {problems.length > 0 && (
        <div role="status" className="text-sm">
          <p className="text-destructive">Projects could not take it as it is:</p>
          <ul className="mt-1 list-disc pl-5">
            {problems.map(({ path, message }) => (
              <li key={`${path} ${message}`}>
                {path && <code>{path}</code>}
                {path && ": "}
                {message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {check.data && problems.length === 0 && Object.keys(value.stages).length > 0 && (
        <p role="status" className="text-sm text-success">
          Projects can take it as it is.
        </p>
      )}
    </div>
  );
}

export const EXAMPLE = `stages:
  build: { agent: developer }
  tests: { suites: [unit] }
  review: { agent: reviewer, verifies: true }
  merge: { kind: merge }
edges:
  - build -> tests
  - tests -> review
  - review -> merge
`;

/** Reads the YAML view into a flow; says why not, if it cannot. */
export function readFlow(read: unknown, onFlow: (draft: FlowDraft) => void): string | undefined {
  if (read === null || read === undefined)
    return "Write the flow's stages, and its edges if it has any.";
  if (typeof read !== "object" || Array.isArray(read)) {
    return "Write the flow's stages, and its edges if it has any.";
  }
  const { stages, edges, ...rest } = read as Record<string, unknown>;
  const others = Object.keys(rest);
  if (others.length > 0) return `A flow has only stages and edges, not ${others.join(", ")}.`;
  if (typeof stages !== "object" || stages === null || Array.isArray(stages)) {
    return "Write the flow's stages under stages:.";
  }
  if (edges !== undefined && edges !== null && !Array.isArray(edges)) {
    return "Write the edges as a list, such as - build -> tests.";
  }
  const all = Object.entries(stages as Record<string, unknown>);
  if (
    all.some(([, stage]) => typeof stage !== "object" || stage === null || Array.isArray(stage))
  ) {
    return "Write each stage as its settings, such as build: { agent: developer }.";
  }
  onFlow({
    stages: stages as FlowDraft["stages"],
    ...(Array.isArray(edges) && { edges }),
  });
  return undefined;
}

function useDebounced<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

function AddPanel({
  draft,
  library,
  builtin,
  checks,
  onAdd,
}: {
  draft: FlowDraft;
  library: string[];
  builtin: { name: string; title: string; kind?: "review" | "check" }[];
  checks: boolean;
  onAdd: (name: string, stage: Record<string, unknown>) => void;
}) {
  const id = useId();
  const [what, setWhat] = useState<string>("agent");
  const [name, setName] = useState("");
  const [agent, setAgent] = useState("developer");
  const [suites, setSuites] = useState("");
  const [to, setTo] = useState("");
  const [image, setImage] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  // A project's own flow asks only its own CI/CD: the others send its data out.
  const [chosenSystem, setSystem] = useState<System>("webhook");
  const system: System = checks ? chosenSystem : "pipeline";
  const [workflow, setWorkflow] = useState("");
  const [environment, setEnvironment] = useState("");
  const [account, setAccount] = useState("");
  const [project, setProject] = useState("");
  const [approved, setApproved] = useState("Approved");
  const [rejected, setRejected] = useState("Declined");
  const [approvals, setApprovals] = useState(1);
  const reviews = builtin.filter((stage) => stage.kind !== "check");
  const nightmillChecks = builtin.filter((stage) => stage.kind === "check");
  const suggested = freeName(
    draft,
    what.startsWith("org://")
      ? what.slice(6)
      : what.startsWith("nightmill-check:")
        ? what.slice(16)
        : what.startsWith("nightmill:")
          ? what.slice(10)
          : (KINDS[what as Kind]?.name ?? "stage"),
  );
  const needsAgent = what === "agent" || what === "verify" || what.startsWith("nightmill:");
  const missing =
    (what === "tests" && suites.trim() === "") ||
    (what === "notify" && to.trim() === "") ||
    (what === "check" && image.trim() === "") ||
    (what === "external" && system !== "pipeline" && (url.trim() === "" || secret.trim() === "")) ||
    (what === "external" &&
      system === "jira" &&
      (project.trim() === "" || approved.trim() === "" || rejected.trim() === ""));
  const add = () => {
    if (missing) return;
    onAdd(
      freeName(draft, name.trim() || suggested),
      stageFor(what, {
        agent: agent.trim() || "developer",
        suites,
        to,
        image,
        url,
        secret,
        system,
        workflow,
        environment,
        account,
        project,
        approved,
        rejected,
        approvals,
      }),
    );
    setName("");
  };
  return (
    // Inside the flow's form, so no form of its own: Enter adds the stage, not the draft.
    <fieldset
      className="min-w-0 space-y-2"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          add();
        }
      }}
    >
      <legend className="font-medium">Add a stage</legend>
      <label className="block space-y-1">
        <span className="block text-xs">What it is</span>
        <select
          className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
          value={what}
          onChange={(event) => setWhat(event.target.value)}
        >
          {Object.entries(KINDS)
            .filter(([kind]) => checks || kind !== "check")
            .map(([kind, { label }]) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          {library.length > 0 && (
            <optgroup label="From the library">
              {library.map((stage) => (
                <option key={stage} value={`org://${stage}`}>
                  org://{stage}
                </option>
              ))}
            </optgroup>
          )}
          {reviews.length > 0 && (
            <optgroup label="An agent checks one concern, with nightmill's instructions">
              {reviews.map((stage) => (
                <option key={stage.name} value={`nightmill:${stage.name}`}>
                  {stage.title}
                </option>
              ))}
            </optgroup>
          )}
          {nightmillChecks.length > 0 && (
            <optgroup label="nightmill's image checks the change">
              {nightmillChecks.map((stage) => (
                <option key={stage.name} value={`nightmill-check:${stage.name}`}>
                  {stage.title}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      <label className="block space-y-1" htmlFor={`${id}-1`}>
        <span className="block text-xs">Name of the new stage</span>
        <Input
          id={`${id}-1`}
          value={name}
          onChange={(event) => setName(event.target.value.toLowerCase())}
          placeholder={suggested}
          maxLength={63}
        />
      </label>
      {needsAgent && (
        <label className="block space-y-1" htmlFor={`${id}-2`}>
          <span className="block text-xs">Agent</span>
          <Input
            id={`${id}-2`}
            value={agent}
            onChange={(event) => setAgent(event.target.value)}
            maxLength={63}
          />
        </label>
      )}
      {what === "tests" && (
        <label className="block space-y-1" htmlFor={`${id}-3`}>
          <span className="block text-xs">Suites</span>
          <Input
            id={`${id}-3`}
            value={suites}
            onChange={(event) => setSuites(event.target.value)}
            placeholder="unit, integration"
          />
        </label>
      )}
      {what === "approval" && (
        <label className="block space-y-1" htmlFor={`${id}-approvals`}>
          <span className="block text-xs">
            How many people approve (from 2: four eyes, never who changed it by hand)
          </span>
          <select
            id={`${id}-approvals`}
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={approvals}
            onChange={(event) => setApprovals(Number(event.target.value))}
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      )}
      {what === "notify" && (
        <label className="block space-y-1" htmlFor={`${id}-4`}>
          <span className="block text-xs">To (channels, by name)</span>
          <Input
            id={`${id}-4`}
            value={to}
            onChange={(event) => setTo(event.target.value)}
            placeholder="releases"
          />
        </label>
      )}
      {what === "check" && (
        <label className="block space-y-1" htmlFor={`${id}-5`}>
          <span className="block text-xs">Image, pinned by its digest</span>
          <Input
            id={`${id}-5`}
            value={image}
            onChange={(event) => setImage(event.target.value)}
            placeholder="ghcr.io/acme/scanner@sha256:…"
          />
        </label>
      )}
      {what === "external" && (
        <>
          <label className="block space-y-1">
            <span className="block text-xs">What it asks</span>
            <select
              className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
              value={system}
              onChange={(event) => setSystem(event.target.value as System)}
            >
              {Object.entries(SYSTEMS)
                .filter(([kind]) => checks || kind === "pipeline")
                .map(([kind, label]) => (
                  <option key={kind} value={kind}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
          {system === "pipeline" && (
            <>
              <label className="block space-y-1" htmlFor={`${id}-6`}>
                <span className="block text-xs">Workflow (GitHub, Bitbucket; empty on GitLab)</span>
                <Input
                  id={`${id}-6`}
                  value={workflow}
                  onChange={(event) => setWorkflow(event.target.value)}
                  placeholder="approve.yml"
                />
              </label>
              <label className="block space-y-1" htmlFor={`${id}-7`}>
                <span className="block text-xs">Environment, passed as the input environment</span>
                <Input
                  id={`${id}-7`}
                  value={environment}
                  onChange={(event) => setEnvironment(event.target.value)}
                  placeholder="production"
                />
              </label>
            </>
          )}
          {system !== "pipeline" && (
            <label className="block space-y-1" htmlFor={`${id}-8`}>
              <span className="block text-xs">
                {system === "webhook"
                  ? "Address it calls"
                  : system === "jira"
                    ? "Jira site"
                    : "ServiceNow instance"}
              </span>
              <Input
                id={`${id}-8`}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder={
                  system === "webhook"
                    ? "https://changes.example.com/nightmill"
                    : system === "jira"
                      ? "https://acme.atlassian.net"
                      : "https://acme.service-now.com"
                }
              />
            </label>
          )}
          {system === "jira" && (
            <>
              <label className="block space-y-1" htmlFor={`${id}-9`}>
                <span className="block text-xs">Project key</span>
                <Input
                  id={`${id}-9`}
                  value={project}
                  onChange={(event) => setProject(event.target.value)}
                  placeholder="CAB"
                />
              </label>
              <label className="block space-y-1" htmlFor={`${id}-10`}>
                <span className="block text-xs">Statuses that approve, comma-separated</span>
                <Input
                  id={`${id}-10`}
                  value={approved}
                  onChange={(event) => setApproved(event.target.value)}
                  placeholder="Approved"
                />
              </label>
              <label className="block space-y-1" htmlFor={`${id}-11`}>
                <span className="block text-xs">Statuses that reject, comma-separated</span>
                <Input
                  id={`${id}-11`}
                  value={rejected}
                  onChange={(event) => setRejected(event.target.value)}
                  placeholder="Declined"
                />
              </label>
            </>
          )}
          {(system === "jira" || system === "servicenow") && (
            <label className="block space-y-1" htmlFor={`${id}-12`}>
              <span className="block text-xs">
                {system === "jira" ? "Account's e-mail address (Jira Cloud)" : "User"}
              </span>
              <Input
                id={`${id}-12`}
                value={account}
                onChange={(event) => setAccount(event.target.value)}
                placeholder="optional"
              />
            </label>
          )}
          {system !== "pipeline" && (
            <label className="block space-y-1" htmlFor={`${id}-13`}>
              <span className="block text-xs">
                {system === "webhook"
                  ? "Secret that signs, stages_…"
                  : "Secret to sign in with, stages_…"}
              </span>
              <Input
                id={`${id}-13`}
                value={secret}
                onChange={(event) => setSecret(event.target.value.toLowerCase())}
                placeholder="change_board"
              />
            </label>
          )}
        </>
      )}
      <Button type="button" className="h-8" disabled={missing} onClick={add}>
        Add the stage
      </Button>
      <p className="text-muted-foreground text-xs">
        It comes last. Connect it on the canvas, or choose it to say where it goes.
      </p>
    </fieldset>
  );
}

function StagePanel({
  draft,
  name,
  onChange,
  onDone,
}: {
  draft: FlowDraft;
  name: string;
  onChange: (draft: FlowDraft, chosen?: Chosen) => void;
  onDone: () => void;
}) {
  const id = useId();
  const [newName, setNewName] = useState(name);
  const [settings, setSettings] = useState(() => stringify(draft.stages[name] ?? {}));
  const [problem, setProblem] = useState<string>();
  const others = ["end", ...Object.keys(draft.stages).filter((other) => other !== name)];
  const writers = Object.keys(draft.stages).filter((other) => other !== name);
  const [onward, setOnward] = useState(others[0] ?? "end");
  const [back, setBack] = useState(writers[0] ?? "");
  const apply = () => {
    setProblem(undefined);
    let stage: unknown;
    try {
      stage = parse(settings);
    } catch (error) {
      setProblem(`That is no YAML: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (typeof stage !== "object" || stage === null || Array.isArray(stage)) {
      setProblem("Write the stage's settings, such as agent: developer.");
      return;
    }
    const renamed = newName.trim();
    if (
      renamed !== name &&
      (!STAGE_NAME.test(renamed) || renamed === "start" || renamed === "end")
    ) {
      setProblem("A name has lowercase letters, digits and single dashes; not start or end.");
      return;
    }
    if (renamed !== name && Object.hasOwn(draft.stages, renamed)) {
      setProblem(`There is a stage ${renamed} already.`);
      return;
    }
    const changed = setStage(draft, name, stage as Record<string, unknown>);
    onChange(renamed === name ? changed : renameStage(changed, name, renamed), {
      type: "stage",
      name: renamed,
    });
  };
  const ways = edgesOf(draft).filter((edge) => edge.from.includes(name));
  return (
    <fieldset
      className="min-w-0 space-y-2"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          apply();
        }
      }}
    >
      <legend className="font-medium">The stage {name}</legend>
      <label className="block space-y-1" htmlFor={`${id}-5`}>
        <span className="block text-xs">Name</span>
        <Input
          id={`${id}-5`}
          value={newName}
          onChange={(event) => setNewName(event.target.value.toLowerCase())}
          maxLength={63}
        />
      </label>
      <label className="block space-y-1" htmlFor={`${id}-6`}>
        <span className="block text-xs">Its settings, as in factory.yaml</span>
        <Textarea
          id={`${id}-6`}
          value={settings}
          onChange={(event) => setSettings(event.target.value)}
          rows={5}
          className="font-mono text-xs"
        />
      </label>
      {problem && <p className="text-destructive text-xs">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="h-8" onClick={apply}>
          Apply
        </Button>
        <Button
          type="button"
          className="h-8"
          variant="outline"
          onClick={() => onChange(removeStage(draft, name))}
        >
          Remove the stage
        </Button>
        <Button type="button" className="h-8" variant="outline" onClick={onDone}>
          Done
        </Button>
      </div>
      <div className="border-border border-t pt-2">
        <p className="text-xs">
          {ways.length === 0
            ? "No way leads on from it yet."
            : `From it: ${ways.map((edge) => `${edge.on === "failed" ? "back to" : "on to"} ${endKey(edge.to)}${edge.when === undefined ? "" : ` if ${whenWords(edge.when)}`}`).join("; ")}.`}
        </p>
        <div className="mt-2 flex gap-2">
          <select
            aria-label="Where its work goes once it passed"
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-card px-2 text-sm"
            value={onward}
            onChange={(event) => setOnward(event.target.value)}
          >
            {others.map((other) => (
              <option key={other} value={other}>
                {other}
              </option>
            ))}
          </select>
          <Button
            type="button"
            className="h-8"
            variant="outline"
            onClick={() =>
              onChange(connect(draft, [name], [onward], "passed"), { type: "stage", name })
            }
          >
            On to it
          </Button>
        </div>
        {writers.length > 0 && (
          <div className="mt-2 flex gap-2">
            <select
              aria-label="Where failed work goes back"
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-card px-2 text-sm"
              value={back}
              onChange={(event) => setBack(event.target.value)}
            >
              {writers.map((other) => (
                <option key={other} value={other}>
                  {other}
                </option>
              ))}
            </select>
            <Button
              type="button"
              className="h-8"
              variant="outline"
              onClick={() =>
                onChange(connect(draft, [name], [back], "failed"), { type: "stage", name })
              }
            >
              Back to it if it fails
            </Button>
          </div>
        )}
      </div>
    </fieldset>
  );
}

function EdgePanel({
  draft,
  index,
  onChange,
  onDone,
}: {
  draft: FlowDraft;
  index: number;
  onChange: (draft: FlowDraft, chosen?: Chosen) => void;
  onDone: () => void;
}) {
  const id = useId();
  const edge = edgesOf(draft).find((each) => each.index === index);
  const onlyLabels =
    edge?.when === undefined ||
    (typeof edge.when === "object" &&
      edge.when !== null &&
      Object.keys(edge.when).every((key) => key === "labels"));
  const [labels, setLabels] = useState(() =>
    onlyLabels && edge?.when !== undefined
      ? ((edge.when as { labels?: string[] }).labels ?? []).join(", ")
      : "",
  );
  const [when, setWhen] = useState(() =>
    edge?.when === undefined || onlyLabels ? "" : stringify(edge.when),
  );
  const [problem, setProblem] = useState<string>();
  if (edge === undefined) return null;
  const apply = () => {
    setProblem(undefined);
    let condition: unknown;
    if (onlyLabels) {
      const list = labels
        .split(",")
        .map((label) => label.trim())
        .filter(Boolean);
      condition = list.length === 0 ? undefined : { labels: list };
    } else {
      try {
        condition = when.trim() === "" ? undefined : parse(when);
      } catch (error) {
        setProblem(`That is no YAML: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    onChange(setEdge(draft, index, { when: condition }), { type: "edge", index });
  };
  return (
    <fieldset
      className="min-w-0 space-y-2"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          apply();
        }
      }}
    >
      <legend className="font-medium">
        {endKey(edge.from)} {edge.on === "failed" ? "back to" : "on to"} {endKey(edge.to)}
      </legend>
      <p className="text-muted-foreground text-xs">
        {edge.on === "failed"
          ? "Where failed work goes back, to be fixed."
          : "Where the work goes once it passed. Of a stage's ways, the first whose condition holds is taken."}
        {edge.implied && " The order of the stages makes it; a change writes the edges out."}
      </p>
      {onlyLabels ? (
        <label className="block space-y-1" htmlFor={`${id}-7`}>
          <span className="block text-xs">Only for tickets with one of these labels</span>
          <Input
            id={`${id}-7`}
            value={labels}
            onChange={(event) => setLabels(event.target.value)}
            placeholder="docs, hotfix"
          />
        </label>
      ) : (
        <label className="block space-y-1" htmlFor={`${id}-8`}>
          <span className="block text-xs">Its condition, as in factory.yaml</span>
          <Textarea
            id={`${id}-8`}
            value={when}
            onChange={(event) => setWhen(event.target.value)}
            rows={4}
            className="font-mono text-xs"
          />
        </label>
      )}
      {edge.from.length > 1 && edge.on === "passed" && (
        <label className="block space-y-1">
          <span className="block text-xs">It goes on once</span>
          <select
            className="h-8 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={edge.join ?? "all"}
            onChange={(event) =>
              onChange(
                setEdge(draft, index, {
                  join: event.target.value === "any" ? "any" : undefined,
                }),
                { type: "edge", index },
              )
            }
          >
            <option value="all">all of them passed</option>
            <option value="any">one of them passed</option>
          </select>
        </label>
      )}
      {problem && <p className="text-destructive text-xs">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="h-8" onClick={apply}>
          Apply
        </Button>
        <Button
          type="button"
          className="h-8"
          variant="outline"
          onClick={() => onChange(removeEdge(draft, index))}
        >
          Remove the way
        </Button>
        <Button type="button" className="h-8" variant="outline" onClick={onDone}>
          Done
        </Button>
      </div>
    </fieldset>
  );
}
