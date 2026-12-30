import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { removeSecret, type SecretsView, secretsQuery, setSecret } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { formatDateTime } from "../lib/format.js";

/** As the server takes them: `<plugin>_<name>` in lowercase. */
const NAME = /^[a-z0-9]+(_[a-z0-9]+)+$/;

/**
 * For administrators: the secrets nightmill's configuration uses, whether each
 * is there, and the others stored in nightmill. Values are set here and never
 * shown again.
 */
export function SecretsPage() {
  const docs = useDocs();
  const secrets = useQuery(secretsQuery);
  const [saved, setSaved] = useState<string>();
  const view = secrets.data;
  const others =
    view?.secrets.filter(({ name }) => !view.needed.some((each) => each.name === name)) ?? [];

  return (
    <>
      <title>Secrets · nightmill</title>
      <h1 className="font-semibold text-2xl tracking-tight">Secrets</h1>
      <p className="mt-1 mb-4 max-w-3xl text-muted-foreground text-sm">
        Tokens, keys and addresses that nightmill's plugins use, such as a code host's token or the
        address of a Slack channel. They are stored encrypted, under nightmill's secrets key, and
        nobody can read them back: not here, not through the API. A file of the same name in{" "}
        <code>secrets/server/</code> wins over a stored one.{" "}
        <a
          href={docs("deployment.md#secrets-stored-in-nightmill")}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          More about it
        </a>
        .
      </p>
      {secrets.isError && <Message error>Cannot read the secrets: {secrets.error.message}</Message>}
      {view && !view.available && (
        <Message error>
          nightmill cannot store secrets: its key <code>secrets/server/secrets_key</code> is
          missing. Run <code>./setup.sh</code> again, or put each secret into a file of its name in{" "}
          <code>secrets/server/</code>.
        </Message>
      )}
      {saved && (
        <p role="status" className="mb-4 text-sm">
          {saved}. nightmill restarts to use it, in a few seconds.
        </p>
      )}
      {view && (
        <div className="max-w-4xl space-y-6">
          <section aria-labelledby="secrets-needed">
            <h2 id="secrets-needed" className="mb-2 font-medium text-base">
              What the configuration uses
            </h2>
            <Card className="p-4 text-sm">
              {view.needed.length === 0 ? (
                <p>Nothing set up needs a secret yet.</p>
              ) : (
                <ul className="divide-y">
                  {view.needed.map((each) => (
                    <SecretRow
                      key={each.name}
                      name={each.name}
                      purpose={each.for}
                      optional={each.optional}
                      stored={view.secrets.find(({ name }) => name === each.name)}
                      file={each.file}
                      vault={view.vault}
                      available={view.available}
                      onSaved={setSaved}
                    />
                  ))}
                </ul>
              )}
            </Card>
          </section>
          <section aria-labelledby="secrets-others">
            <h2 id="secrets-others" className="mb-2 font-medium text-base">
              Other stored secrets
            </h2>
            <Card className="space-y-3 p-4 text-sm">
              {others.length === 0 ? (
                <p className="text-muted-foreground">None.</p>
              ) : (
                <ul className="divide-y">
                  {others.map((each) => (
                    <SecretRow
                      key={each.name}
                      name={each.name}
                      purpose="Not used by the configuration now"
                      optional
                      stored={each}
                      file={each.file}
                      vault={false}
                      available={view.available}
                      onSaved={setSaved}
                    />
                  ))}
                </ul>
              )}
              {view.available && <AddSecret onSaved={setSaved} />}
            </Card>
          </section>
        </div>
      )}
    </>
  );
}

function SecretRow({
  name,
  purpose,
  optional,
  stored,
  file,
  vault,
  available,
  onSaved,
}: {
  name: string;
  purpose: string;
  optional: boolean;
  stored: SecretsView["secrets"][number] | undefined;
  file: boolean;
  vault: boolean;
  available: boolean;
  onSaved: (text: string) => void;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const done = (text: string) => {
    setEditing(false);
    setValue("");
    onSaved(text);
    return client.invalidateQueries({ queryKey: ["secrets"] });
  };
  const save = useMutation({
    mutationFn: () => setSecret(name, value.trim()),
    onSuccess: () => done(`${name} is stored`),
  });
  const remove = useMutation({
    mutationFn: () => removeSecret(name),
    onSuccess: () => done(`${name} is removed`),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (value.trim() !== "") save.mutate();
  };
  const status = file ? (
    <Badge>a file sets it</Badge>
  ) : stored ? (
    <Badge>
      stored{stored.updatedBy ? ` by ${stored.updatedBy}` : ""}, {formatDateTime(stored.updatedAt)}
    </Badge>
  ) : optional ? (
    <Badge>not set (optional)</Badge>
  ) : (
    <Badge tone="destructive">{vault ? "not here: from Vault?" : "missing"}</Badge>
  );

  return (
    <li className="space-y-2 py-2" aria-label={name}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <code className="font-medium">{name}</code>
        {status}
        <span className="text-muted-foreground">{purpose}</span>
        {available && !file && !editing && (
          <span className="ml-auto flex gap-2">
            <Button variant="outline" className="h-7 px-2" onClick={() => setEditing(true)}>
              {stored ? "Replace" : "Set"}
            </Button>
            {stored && (
              <Button
                variant="outline"
                className="h-7 px-2"
                disabled={remove.isPending}
                onClick={() => {
                  if (window.confirm(`Remove ${name}? What uses it stops working.`)) {
                    remove.mutate();
                  }
                }}
              >
                Remove
              </Button>
            )}
          </span>
        )}
      </div>
      {editing && (
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-label={`Value of ${name}`}
            className="max-w-md"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" disabled={save.isPending || value.trim() === ""}>
            Store
          </Button>
          <Button type="button" variant="outline" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </form>
      )}
      {(save.isError || remove.isError) && (
        <p role="alert" className="text-destructive">
          {(save.error ?? remove.error)?.message}
        </p>
      )}
    </li>
  );
}

function AddSecret({ onSaved }: { onSaved: (text: string) => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: () => {
      if (!NAME.test(name.trim())) {
        throw new Error("use <plugin>_<name> in lowercase, such as sentry_client_secret");
      }
      return setSecret(name.trim(), value.trim());
    },
    onSuccess: () => {
      onSaved(`${name.trim()} is stored`);
      setName("");
      setValue("");
      return client.invalidateQueries({ queryKey: ["secrets"] });
    },
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
      className="space-y-2 border-t pt-3"
    >
      <h3 className="font-medium">Store another one</h3>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label htmlFor="secret-name" className="block">
            Name
          </label>
          <Input
            id="secret-name"
            value={name}
            spellCheck={false}
            placeholder="sentry_client_secret"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="secret-value" className="block">
            Value
          </label>
          <Input
            id="secret-value"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={save.isPending || name === "" || value.trim() === ""}>
          Store
        </Button>
      </div>
      {save.isError && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
    </form>
  );
}
