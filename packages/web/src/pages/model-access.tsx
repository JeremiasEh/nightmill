import { sealSecret } from "@nightmill/sdk/sealed";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { BrandMark } from "../components/brand.js";
import { PageHeader } from "../components/page-header.js";
import { Picker, type PickerOption } from "../components/picker.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import {
  type ModelAccessView,
  type ModelProviderInput,
  modelAccessQuery,
  removeModelProvider,
  sessionQuery,
  setModelCredential,
  setModelProvider,
} from "../lib/api.js";

type Kind = ModelProviderInput["kind"];

/** How each kind of provider is called. */
const KIND_LABELS: Record<Kind, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  custom: "Your own model",
};

/** How each credential is called, and where to get it, by the part after the provider's name. */
const CREDENTIALS: Record<string, Record<string, { label: string; hint: string }>> = {
  anthropic: {
    api_key: {
      label: "Anthropic API key",
      hint: "Starts with sk-ant-. Create one in the Anthropic Console.",
    },
    oauth_token: {
      label: "Claude subscription token",
      hint: "Made with claude setup-token on a computer where you are signed in to Claude.",
    },
  },
  openai: {
    api_key: {
      label: "OpenAI API key",
      hint: "Starts with sk-. Create one on platform.openai.com.",
    },
  },
  bedrock: {
    api_key: {
      label: "Amazon Bedrock API key",
      hint: "Create one in the AWS console, under Amazon Bedrock → API keys.",
    },
  },
  vertex: {
    service_account: {
      label: "Service account key",
      hint: "Paste the content of the JSON key file of a service account with the role Vertex AI User.",
    },
  },
  custom: {
    api_key: { label: "API key", hint: "The key your server asks for." },
  },
};

const SOURCES = {
  file: { text: "in a file on the server", tone: "success" },
  sealed: { text: "entered here", tone: "success" },
  missing: { text: "missing", tone: "warning" },
} as const;

/** The providers, those of the config file first. */
function providersOf(status: ModelAccessView): string[] {
  const managed = Object.keys(status.managed ?? {});
  const all = new Set([...Object.keys(status.credentials), ...managed]);
  return [...all].sort((a, b) => Number(managed.includes(a)) - Number(managed.includes(b)));
}

/** Whether a provider can be used: it has its credential, or needs none. */
function ready(status: ModelAccessView, provider: string): boolean {
  const credential = status.credentials[provider];
  return credential === undefined || credential.source !== "missing";
}

/** Whether at least one model provider can be used; undefined while unknown. */
export function useModelAccessDone(): boolean | undefined {
  const status = useQuery(modelAccessQuery).data;
  if (status === undefined) return undefined;
  return providersOf(status).some((provider) => ready(status, provider));
}

/** Model access as a page of its own, beside the models it makes possible. */
export function ModelAccessPage() {
  const session = useQuery(sessionQuery).data;
  return (
    <>
      <PageHeader
        title="Model access"
        description="The providers your models come from, and the key or subscription for each. A key is sealed in your browser for the egress proxy, the one part that calls the models; nightmill's server never reads it."
        docs="web.md#model-access"
      />
      {!session ? null : session.role === "admin" ? (
        <div className="max-w-3xl">
          <ModelAccess />
        </div>
      ) : (
        <p className="text-muted-foreground">An administrator sets up the model providers.</p>
      )}
    </>
  );
}

/**
 * The model providers and their credentials. The browser seals a credential
 * for the egress proxy, the one part that calls the model: nightmill's server
 * only passes it on.
 */
export function ModelAccess({ suggested }: { suggested?: string | undefined } = {}) {
  const status = useQuery(modelAccessQuery);
  // A plan may suggest one: it is open to fill in, as if chosen.
  const [chosen, setChosen] = useState<string[]>(suggested === undefined ? [] : [suggested]);
  if (status.isPending) return <p className="text-muted-foreground">Asking the egress proxy…</p>;
  if (status.isError) {
    return (
      <p role="alert" className="text-destructive">
        {status.error.message}
      </p>
    );
  }
  const view = status.data;
  const providers = providersOf(view);
  const usable = providers.filter((provider) => ready(view, provider));
  const managed = view.managed;
  // Providers of the config file that are not among the choices, such as one of your own.
  const others = providers.filter(
    (provider) => managed?.[provider] === undefined && !CHOICES.some((c) => c.name === provider),
  );
  const options: PickerOption<string>[] = [
    ...CHOICES.filter((choice) => choice.kind !== "custom" || view.allowCustom !== false)
      .filter((choice) => managed !== undefined || providers.includes(choice.name))
      .map((choice) => ({
        id: choice.id,
        title: choice.label,
        text: choice.about,
        brand: choice.brand,
        initials: choice.initials,
        done: choice.kind !== "custom" && usable.includes(choice.name),
        blocked:
          choice.id === "claude" && !view.allowSubscription && !providers.includes("claude")
            ? "The operator has not allowed subscriptions: allowSubscription in the egress proxy's config file."
            : undefined,
      })),
    ...others.map((name) => ({
      id: `file:${name}`,
      title: name,
      text: "From the egress proxy's config file.",
      brand: "server",
      done: usable.includes(name),
    })),
  ];

  return (
    <div className="space-y-6">
      {usable.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-medium">Ready to use</h3>
          <ul className="flex flex-wrap gap-2">
            {usable.map((provider) => (
              <li key={provider}>
                <Badge tone="success">{provider}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Picker
        legend="Which model providers do you use? Choose one or more."
        options={options}
        chosen={chosen}
        onChange={setChosen}
        footer={
          managed === undefined ? (
            <p className="text-muted-foreground">
              This egress proxy takes its providers from its config file only, egress.json.
            </p>
          ) : undefined
        }
      />
      {chosen.map((id) => (
        <ChosenProvider key={id} id={id} view={view} providers={providers} />
      ))}
    </div>
  );
}

/** What a chosen provider needs: setting it up, then its key, or only the key. */
function ChosenProvider({
  id,
  view,
  providers,
}: {
  id: string;
  view: ModelAccessView;
  providers: string[];
}) {
  const choice = CHOICES.find((each) => each.id === id);
  const fromFile = id.startsWith("file:") ? id.slice("file:".length) : undefined;
  const title = choice?.label ?? fromFile ?? id;
  // Your own models: each one set up here, and a form for the next.
  const existing =
    fromFile !== undefined
      ? [fromFile]
      : choice?.kind === "custom"
        ? providers.filter((name) => view.managed?.[name]?.kind === "custom")
        : choice !== undefined && providers.includes(choice.name)
          ? [choice.name]
          : [];
  const canAdd =
    choice !== undefined &&
    view.managed !== undefined &&
    (choice.kind === "custom" || existing.length === 0);
  return (
    <section aria-label={title} className="space-y-4 rounded-md border p-4">
      <h3 className="flex items-center gap-2 font-medium">
        <BrandMark brand={choice?.brand ?? "server"} initials={choice?.initials} />
        {title}
      </h3>
      {existing.map((name) => (
        <Provider key={name} name={name} status={view} />
      ))}
      {canAdd && (
        <NewProvider
          key={choice.id}
          choice={choice}
          taken={providers}
          again={choice.kind === "custom" && existing.length > 0}
        />
      )}
    </section>
  );
}

function Provider({ name, status }: { name: string; status: ModelAccessView }) {
  const client = useQueryClient();
  const managed = status.managed?.[name];
  const credential = status.credentials[name];
  const remove = useMutation({
    mutationFn: () => removeModelProvider(name),
    onSuccess: () => client.invalidateQueries(modelAccessQuery),
  });
  const kind: Kind = managed?.kind ?? (name in CREDENTIALS ? (name as Kind) : "custom");
  const title = managed === undefined ? name : `${name}: ${describe(managed)}`;

  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{title}</span>
        {managed === undefined && <Badge tone="neutral">config file</Badge>}
        {credential === undefined && <Badge tone="success">needs no key</Badge>}
        {managed !== undefined && (
          <Button
            variant="outline"
            className="h-7"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
            aria-label={`Remove ${name}`}
          >
            Remove
          </Button>
        )}
      </p>
      {remove.isError && (
        <p role="alert" className="text-destructive">
          {remove.error.message}
        </p>
      )}
      {credential !== undefined && (
        <Credential
          name={credential.name}
          seal={credential.seal ?? credential.name}
          source={credential.source}
          kind={kind}
          provider={name}
          sealingKey={status.sealingKey}
        />
      )}
    </div>
  );
}

function describe(provider: ModelProviderInput): string {
  switch (provider.kind) {
    case "anthropic":
      return provider.credential === "oauth" ? "Claude subscription" : "Anthropic API";
    case "bedrock":
      return `Amazon Bedrock in ${provider.region}`;
    case "vertex":
      return `Google Vertex AI, ${provider.project} in ${provider.region}`;
    case "custom":
      return provider.upstream;
    default:
      return KIND_LABELS[provider.kind];
  }
}

function Credential({
  name,
  seal,
  source,
  kind,
  provider,
  sealingKey,
}: {
  name: string;
  /** What it is sealed under: for a provider set up here, its name and address. */
  seal: string;
  source: "file" | "sealed" | "missing";
  kind: Kind;
  provider: string;
  sealingKey: string | undefined;
}) {
  const client = useQueryClient();
  const suffix = name.slice(provider.length + 1);
  const known = CREDENTIALS[kind]?.[suffix] ?? { label: name, hint: "" };
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: async (text: string) => {
      if (sealingKey === undefined) throw new Error("the egress proxy has no sealing key");
      await setModelCredential(name, await sealSecret(sealingKey, seal, text));
    },
    onSuccess: () => {
      setValue("");
      return client.invalidateQueries(modelAccessQuery);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (value.trim() !== "") save.mutate(value.trim());
  };
  const shown = SOURCES[source];

  return (
    <div className="space-y-3">
      <p className="flex items-center gap-2">
        <span>{known.label}</span>
        <Badge tone={shown.tone}>{shown.text}</Badge>
      </p>
      {source === "file" ? (
        <p className="text-muted-foreground">
          The file deploy/secrets/egress/{name} sets it. To enter one here, remove the file first.
        </p>
      ) : sealingKey === undefined ? (
        <p>
          Put it into <code>deploy/secrets/egress/{name}</code> on the server, or run{" "}
          <code>./setup.sh</code> again to be able to enter it here.
        </p>
      ) : (
        <form onSubmit={submit} className="space-y-2">
          <label htmlFor={name} className="block">
            {source === "sealed" ? `Replace the ${known.label}` : known.label}
          </label>
          <Input
            id={name}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            aria-describedby={`${name}-hint`}
          />
          <p id={`${name}-hint`} className="text-muted-foreground text-xs">
            {known.hint} Your browser encrypts it for the egress proxy, the part of nightmill that
            calls the model; the server only passes it on and cannot read it.
            {seal !== name &&
              " It works only with this provider's address: change the address, and enter it again."}
          </p>
          {save.isError && (
            <p role="alert" className="text-destructive">
              {save.error.message}
            </p>
          )}
          {save.isSuccess && <p role="status">Stored. Only the egress proxy can read it.</p>}
          <Button type="submit" disabled={save.isPending || value.trim() === ""}>
            Store
          </Button>
        </form>
      )}
    </div>
  );
}

/** What can be added, with the name it gets unless that is taken. */
const CHOICES: {
  id: string;
  kind: Kind;
  name: string;
  label: string;
  about: string;
  brand?: string;
  initials?: string;
}[] = [
  {
    id: "anthropic",
    brand: "anthropic",
    kind: "anthropic",
    name: "anthropic",
    label: "Anthropic API",
    about: "Claude models, paid per use with an API key.",
  },
  {
    id: "claude",
    brand: "claude",
    kind: "anthropic",
    name: "claude",
    label: "Claude subscription",
    about: "Claude models with a Pro or Max plan, where the operator allows it.",
  },
  {
    id: "openai",
    initials: "AI",
    kind: "openai",
    name: "openai",
    label: "OpenAI",
    about: "GPT models, with an API key.",
  },
  {
    id: "bedrock",
    initials: "AWS",
    kind: "bedrock",
    name: "bedrock",
    label: "Amazon Bedrock",
    about: "Claude and other models in your AWS account.",
  },
  {
    id: "vertex",
    brand: "googlecloud",
    kind: "vertex",
    name: "vertex",
    label: "Google Vertex AI",
    about: "Claude and other models in your Google Cloud project.",
  },
  {
    id: "custom",
    brand: "ollama",
    kind: "custom",
    name: "",
    label: "Your own model",
    about: "Ollama, vLLM, LiteLLM or any other server with an API in OpenAI's form.",
  },
];

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function NewProvider({
  choice,
  taken,
  again,
}: {
  choice: (typeof CHOICES)[number];
  taken: string[];
  /** Another one of its kind: your own models can be several. */
  again: boolean;
}) {
  const client = useQueryClient();
  // Vertex AI: global serves the most models, often the newest only.
  const [fields, setFields] = useState<Record<string, string>>(
    choice.kind === "vertex" ? { region: "global" } : {},
  );
  const [needsKey, setNeedsKey] = useState(false);
  const field = (key: string) => ({
    value: fields[key] ?? "",
    onChange: (event: { target: { value: string } }) =>
      setFields({ ...fields, [key]: event.target.value }),
  });
  const add = useMutation({
    mutationFn: async () => {
      const name = choice.kind === "custom" ? (fields.name ?? "").trim() : choice.name;
      if (!NAME.test(name)) throw new Error("name it with lowercase letters, digits and dashes");
      if (taken.includes(name)) throw new Error(`there is a provider ${name} already`);
      await setModelProvider(name, inputOf(choice.id, fields, needsKey));
    },
    onSuccess: () => {
      setFields({});
      setNeedsKey(false);
      return client.invalidateQueries(modelAccessQuery);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    add.mutate();
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {again && <p className="font-medium">Another model of your own</p>}
      {choice.kind === "bedrock" && (
        <Field
          id="bedrock-region"
          label="AWS region"
          hint="Such as eu-central-1."
          {...field("region")}
        />
      )}
      {choice.kind === "vertex" && (
        <>
          <Field
            id="vertex-project"
            label="Google Cloud project"
            hint="Its id, such as my-project-123."
            {...field("project")}
          />
          <Field
            id="vertex-region"
            label="Region"
            hint="global serves the most models, often the newest only there. A region such as europe-west1 keeps the data in it, may cost more, and offers fewer models. The key stays when you change it."
            {...field("region")}
          />
        </>
      )}
      {choice.kind === "custom" && (
        <>
          <Field
            id="custom-name"
            label="Name"
            hint="How models are named in factory.yaml: ollama gives ollama/llama4."
            {...field("name")}
          />
          <Field
            id="custom-upstream"
            label="Address"
            hint="The API's base URL, usually ending in /v1, such as http://ollama:11434/v1. Plain http works only for a server in your own network."
            {...field("upstream")}
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={needsKey}
              onChange={(event) => setNeedsKey(event.target.checked)}
            />
            It asks for an API key
          </label>
        </>
      )}
      {(choice.kind === "anthropic" || choice.kind === "openai") && (
        <p className="text-muted-foreground">Add it, then enter its key.</p>
      )}
      {add.isError && (
        <p role="alert" className="text-destructive">
          {add.error.message}
        </p>
      )}
      <Button type="submit" disabled={add.isPending}>
        Add {choice.label}
      </Button>
    </form>
  );
}

function inputOf(
  choice: string,
  fields: Record<string, string>,
  needsKey: boolean,
): ModelProviderInput {
  const text = (key: string) => (fields[key] ?? "").trim();
  switch (choice) {
    case "claude":
      return { kind: "anthropic", credential: "oauth" };
    case "anthropic":
      return { kind: "anthropic", credential: "api-key" };
    case "openai":
      return { kind: "openai" };
    case "bedrock":
      return { kind: "bedrock", region: text("region") };
    case "vertex":
      return { kind: "vertex", project: text("project"), region: text("region") };
    default:
      return {
        kind: "custom",
        upstream: text("upstream"),
        credential: needsKey ? "api-key" : "none",
      };
  }
}

function Field({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: string;
  onChange: (event: { target: { value: string } }) => void;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block">
        {label}
      </label>
      <Input id={id} value={value} onChange={onChange} aria-describedby={`${id}-hint`} />
      <p id={`${id}-hint`} className="text-muted-foreground text-xs">
        {hint}
      </p>
    </div>
  );
}
