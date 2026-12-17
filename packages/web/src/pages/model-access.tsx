import { sealSecret } from "@nightmill/sdk/sealed";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { modelAccessQuery, setModelCredential } from "../lib/api.js";

/** How each credential is called, and where to get it. */
const KINDS: Record<string, { label: string; hint: string }> = {
  anthropic_api_key: {
    label: "Anthropic API key",
    hint: "Starts with sk-ant-. Create one in the Anthropic Console.",
  },
  anthropic_oauth_token: {
    label: "Claude subscription token",
    hint: "Made with claude setup-token on a computer where you are logged in to Claude.",
  },
};

const SOURCES = {
  file: { text: "in a file on the server", tone: "success" },
  sealed: { text: "entered here", tone: "success" },
  missing: { text: "missing", tone: "warning" },
} as const;

/** Whether every model provider has its credential; undefined while unknown. */
export function useModelAccessDone(): boolean | undefined {
  const status = useQuery(modelAccessQuery).data;
  if (status === undefined) return undefined;
  return Object.values(status.credentials).every(({ source }) => source !== "missing");
}

/**
 * The model credentials. The browser seals them for the egress proxy, the one
 * part that calls the model: nightmill's server only passes them on.
 */
export function ModelAccess() {
  const status = useQuery(modelAccessQuery);
  if (status.isPending) return <p className="text-muted-foreground">Asking the egress proxy…</p>;
  if (status.isError) {
    return (
      <p role="alert" className="text-destructive">
        {status.error.message}
      </p>
    );
  }
  const { sealingKey, credentials } = status.data;
  const providers = Object.entries(credentials);
  if (providers.length === 0) {
    return <p>No model provider is configured in deploy/config/egress.json.</p>;
  }
  return (
    <div className="space-y-4">
      {providers.map(([provider, credential]) => (
        <Credential
          key={provider}
          name={credential.name}
          source={credential.source}
          sealingKey={sealingKey}
        />
      ))}
    </div>
  );
}

function Credential({
  name,
  source,
  sealingKey,
}: {
  name: string;
  source: "file" | "sealed" | "missing";
  sealingKey: string | undefined;
}) {
  const client = useQueryClient();
  const kind = KINDS[name] ?? { label: name, hint: "" };
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: async (text: string) => {
      if (sealingKey === undefined) throw new Error("the egress proxy has no sealing key");
      await setModelCredential(name, await sealSecret(sealingKey, name, text));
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
        <span className="font-medium">{kind.label}</span>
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
            {source === "sealed" ? `Replace the ${kind.label}` : kind.label}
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
            {kind.hint} Your browser encrypts it for the egress proxy, the part of nightmill that
            calls the model; the server only passes it on and cannot read it.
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
