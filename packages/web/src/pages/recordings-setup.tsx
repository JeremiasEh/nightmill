import type { RecordingsSetupView } from "@nightmill/server/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Picker } from "../components/picker.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { recordingsSetupQuery, setUpRecordings } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { formatBytes } from "../lib/format.js";
import { STORAGES, StorageFields, storageBody, storedStorage } from "./backup-copies.js";

/** Where the recordings stay without storage elsewhere. */
const HERE = "here";

/**
 * Where test recordings, such as videos of a ticket's screens, are kept, and
 * how long after the ticket is over.
 */
export function RecordingsSetup() {
  const { data, error } = useQuery(recordingsSetupQuery);
  const [editing, setEditing] = useState(false);
  const docs = useDocs();
  if (error)
    return <p className="text-destructive">Cannot read how recordings are kept: {error.message}</p>;
  if (data === undefined) return null;
  const { settings } = data;
  const days = settings.keepDays === 1 ? "1 day" : `${settings.keepDays} days`;
  return (
    <div className="space-y-3">
      <p>
        Videos and screenshots the tests take of a ticket's work, for its review: see{" "}
        <a
          href={docs("factory-yaml.md#recordings")}
          className="text-primary underline underline-offset-4"
        >
          recordings
        </a>
        . The latest of each test stage is kept,{" "}
        {settings.keepDays === 0
          ? "until the ticket is done or cancelled"
          : `until ${days} after the ticket is done or cancelled`}
        ,{" "}
        {data.where ? (
          <>
            in <code>{data.where}</code>
          </>
        ) : (
          "on this server, in its git copies"
        )}
        .
        {data.files !== undefined && data.files > 0 && (
          <>
            {" "}
            Now {data.files} {data.files === 1 ? "file" : "files"} of {data.runs}{" "}
            {data.runs === 1 ? "run" : "runs"}, {formatBytes(data.bytes ?? 0)}.
          </>
        )}
      </p>
      {editing ? (
        <RecordingsForm view={data} onCancel={() => setEditing(false)} />
      ) : (
        data.changeable && (
          <Button variant="outline" onClick={() => setEditing(true)}>
            Change…
          </Button>
        )
      )}
      {!data.changeable && (
        <p className="text-muted-foreground">nightmill.yaml sets this: change it there.</p>
      )}
    </div>
  );
}

function RecordingsForm({ view, onCancel }: { view: RecordingsSetupView; onCancel: () => void }) {
  const save = useMutation({ mutationFn: setUpRecordings });
  const { settings } = view;
  const [chosen, setChosen] = useState<string[]>(() => [storedStorage(settings)?.id ?? HERE]);
  const storage = STORAGES.find((each) => each.id === chosen[0]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const keepDays = Number(data.get("keepDays") || 0);
    save.mutate({ keepDays, ...(storage ? storageBody(storage, data) : {}) });
  };

  if (save.isSuccess) {
    return <p role="status">Saved. nightmill restarts to use it.</p>;
  }
  return (
    <form onSubmit={submit} className="space-y-4" aria-label="Keeping recordings">
      <div className="space-y-2">
        <label htmlFor="keepDays" className="block">
          Days to keep them after the ticket is over
        </label>
        <Input
          id="keepDays"
          name="keepDays"
          type="number"
          min={0}
          max={3650}
          required
          defaultValue={String(settings.keepDays)}
          aria-describedby="keepDays-hint"
        />
        <p id="keepDays-hint" className="text-muted-foreground text-xs">
          0: they go as soon as the ticket is done or cancelled.
        </p>
      </div>
      <Picker
        legend="Where?"
        multiple={false}
        chosen={chosen}
        onChange={setChosen}
        options={[
          {
            id: HERE,
            title: "This server",
            text: "In the git copies of the repositories, on the server's disk",
            brand: "server",
          },
          ...STORAGES.map((each) => ({
            id: each.id,
            title: each.title,
            text: each.endpoint ?? each.example,
            brand: each.brand,
            initials: each.initials,
          })),
        ]}
      />
      {storage && (
        <>
          <p className="text-muted-foreground">
            nightmill checks that it may write, list and delete there, then moves each recording
            there once a test run ends, and deletes it when it is due. Give it access to a bucket or
            folder for this alone: the files are not encrypted, so that they play in the browser.
            Recordings kept so far stay where they are.
          </p>
          <StorageFields storage={storage} settings={settings} prefix="recordings/" />
        </>
      )}
      {save.isError && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Checking…" : storage ? "Check and save" : "Save"}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
