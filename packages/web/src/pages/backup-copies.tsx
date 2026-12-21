import type { BackupsView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Picker } from "../components/picker.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { copyNow, setUpCopies, stopCopies } from "../lib/api.js";
import { formatAge } from "../lib/format.js";

/**
 * Copies of the backups elsewhere, in case the disk is lost: how they go, and
 * setting them up.
 */
export function BackupCopies({ view, now }: { view: BackupsView; now: number }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey: ["backups"] });
  const run = useMutation({ mutationFn: copyNow, onSuccess: refresh });
  const stop = useMutation({ mutationFn: stopCopies });
  const { copies, copiesChangeable: changeable } = view;

  if (stop.isSuccess) {
    return (
      <p role="status">
        Backups are no longer copied. nightmill restarts; the copies made so far stay where they
        are.
      </p>
    );
  }
  if (editing || (copies === undefined && changeable)) {
    return (
      <CopiesForm
        settings={view.copiesSettings}
        onCancel={copies === undefined ? undefined : () => setEditing(false)}
      />
    );
  }
  if (copies === undefined) return null;

  const latest = copies.copies[0];
  return (
    <div className="space-y-2">
      <h3 className="font-medium">Copies elsewhere</h3>
      {copies.error !== undefined ? (
        <p role="alert" className="text-destructive">
          The backups could not be copied to <code>{copies.where}</code>
          {copies.checkedAt && <> {formatAge(copies.checkedAt, now)}</>}: {copies.error}
        </p>
      ) : latest !== undefined ? (
        <p>
          Copied to <code>{copies.where}</code>: the latest {copies.copies.length} of {copies.keep}{" "}
          are kept there; the newest is from {formatAge(latest.at, now)}.
        </p>
      ) : (
        <p>
          The backups are copied to <code>{copies.where}</code>
          {copies.checkedAt ? ", as soon as there is one." : "; the first copy follows shortly."}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Copying…" : "Copy now"}
        </Button>
        {changeable && (
          <>
            <Button variant="outline" onClick={() => setEditing(true)}>
              Change…
            </Button>
            <Button
              variant="outline"
              disabled={stop.isPending}
              onClick={() => {
                if (window.confirm("Stop copying the backups? The copies made so far stay.")) {
                  stop.mutate();
                }
              }}
            >
              Stop copying
            </Button>
          </>
        )}
      </div>
      {(run.error ?? stop.error) && (
        <p role="alert" className="text-destructive">
          {(run.error ?? stop.error)?.message}
        </p>
      )}
    </div>
  );
}

interface Storage {
  id: string;
  title: string;
  brand?: string;
  initials?: string;
  /** Filled in where it is the same for everyone in a region. */
  endpoint?: string;
  /** Shown where it is the account's own. */
  example: string;
  region: string;
  pathStyle?: boolean;
  /** How its host names look, to recognize stored settings. */
  host: RegExp;
}

/** S3-compatible storage nightmill knows, with what to fill in for each. */
const STORAGES: readonly Storage[] = [
  {
    id: "aws",
    title: "AWS S3",
    initials: "AWS",
    endpoint: "https://s3.eu-central-1.amazonaws.com",
    example: "https://s3.<region>.amazonaws.com",
    region: "eu-central-1",
    host: /amazonaws\.com$/,
  },
  {
    id: "r2",
    title: "Cloudflare R2",
    brand: "cloudflare",
    example: "https://<account id>.r2.cloudflarestorage.com",
    region: "auto",
    host: /r2\.cloudflarestorage\.com$/,
  },
  {
    id: "b2",
    title: "Backblaze B2",
    brand: "backblaze",
    endpoint: "https://s3.eu-central-003.backblazeb2.com",
    example: "https://s3.<region>.backblazeb2.com",
    region: "eu-central-003",
    host: /backblazeb2\.com$/,
  },
  {
    id: "hetzner",
    title: "Hetzner",
    brand: "hetzner",
    endpoint: "https://fsn1.your-objectstorage.com",
    example: "https://<fsn1, nbg1 or hel1>.your-objectstorage.com",
    region: "fsn1",
    host: /your-objectstorage\.com$/,
  },
  {
    id: "stackit",
    title: "STACKIT",
    initials: "ST",
    endpoint: "https://object.storage.eu01.onstackit.cloud",
    example: "https://object.storage.<eu01 or eu02>.onstackit.cloud",
    region: "eu01",
    host: /onstackit\.cloud$/,
  },
  {
    id: "wasabi",
    title: "Wasabi",
    brand: "wasabi",
    endpoint: "https://s3.eu-central-1.wasabisys.com",
    example: "https://s3.<region>.wasabisys.com",
    region: "eu-central-1",
    host: /wasabisys\.com$/,
  },
  {
    id: "minio",
    title: "MinIO",
    brand: "minio",
    example: "https://minio.example.com",
    region: "us-east-1",
    pathStyle: true,
    host: /^$/,
  },
  {
    id: "other",
    title: "Other",
    brand: "bucket",
    example: "https://s3.example.com",
    region: "us-east-1",
    host: /^$/,
  },
];

/** Which storage stored settings are for, by the endpoint's host; Other when unknown. */
function storageOf(endpoint: string | undefined): Storage | undefined {
  if (endpoint === undefined) return undefined;
  let host = "";
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return STORAGES.at(-1);
  }
  return STORAGES.find((each) => each.host.test(host)) ?? STORAGES.at(-1);
}

function CopiesForm({
  settings,
  onCancel,
}: {
  settings: BackupsView["copiesSettings"];
  onCancel: (() => void) | undefined;
}) {
  const save = useMutation({ mutationFn: setUpCopies });
  const s3 = settings?.s3;
  const [chosen, setChosen] = useState<string[]>(() => {
    const known = storageOf(s3?.endpoint);
    return known ? [known.id] : [];
  });
  const storage = STORAGES.find((each) => each.id === chosen[0]);
  // Stored settings stay as they are, for the storage they are for.
  const current =
    storage !== undefined && storageOf(s3?.endpoint)?.id === storage.id ? s3 : undefined;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const accessKeyId = field("accessKeyId");
    const secretAccessKey = field("secretAccessKey");
    save.mutate({
      s3: {
        endpoint: field("endpoint").replace(/\/+$/, ""),
        region: field("region") || "us-east-1",
        bucket: field("bucket"),
        prefix: field("prefix"),
        pathStyle: data.get("pathStyle") === "on",
      },
      keep: Number(field("keep") || 30),
      ...(accessKeyId || secretAccessKey ? { accessKeyId, secretAccessKey } : {}),
    });
  };

  if (save.isSuccess) {
    return (
      <p role="status">
        Copies are set up. nightmill restarts, then copies the backups; this page shows how it went.
      </p>
    );
  }

  return (
    <details open={settings !== undefined} className="space-y-4">
      <summary className="cursor-pointer">Copy the backups to S3-compatible storage</summary>
      <form onSubmit={submit} className="mt-3 space-y-4">
        <p className="text-muted-foreground">
          nightmill copies each checked backup there, such as to AWS S3, Cloudflare R2, Backblaze
          B2, Hetzner, STACKIT Object Storage, Wasabi or MinIO, and keeps the latest. Give it a key
          that may only list, write and delete in this bucket. The copies are encrypted with the key
          in <code>secrets/</code>, which is not copied: the storage cannot read them, and without
          that key nobody can. Keep it elsewhere, too.
        </p>
        <Picker
          legend="Where to?"
          multiple={false}
          chosen={chosen}
          onChange={setChosen}
          options={STORAGES.map((each) => ({
            id: each.id,
            title: each.title,
            text: each.endpoint ?? each.example,
            brand: each.brand,
            initials: each.initials,
          }))}
        />
        {storage && (
          <div key={storage.id} className="space-y-4">
            <Field
              id="endpoint"
              label="Address of the storage"
              hint={`Such as ${storage.example}.`}
              defaultValue={current?.endpoint ?? storage.endpoint}
              placeholder={storage.example}
              type="url"
              required
            />
            <Field id="bucket" label="Bucket" defaultValue={current?.bucket} required />
            <Field
              id="prefix"
              label="Folder in the bucket"
              hint="Ends with /; empty for the bucket's top."
              defaultValue={current?.prefix ?? "nightmill/"}
            />
            <Field
              id="region"
              label="Region"
              hint="us-east-1 where the storage has none; auto for Cloudflare R2."
              defaultValue={current?.region ?? storage.region}
              placeholder="us-east-1"
            />
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                name="pathStyle"
                defaultChecked={current?.pathStyle ?? storage.pathStyle === true}
              />
              The bucket goes in the path, not the host name (MinIO, and some others)
            </label>
            <Field
              id="accessKeyId"
              label="Access key ID"
              hint={settings ? "Empty, with the secret below: keep the stored key." : undefined}
              autoComplete="off"
              required={settings === undefined}
            />
            <Field
              id="secretAccessKey"
              label="Secret access key"
              hint="Kept encrypted; nobody can read it back."
              type="password"
              autoComplete="off"
              required={settings === undefined}
            />
            <Field
              id="keep"
              label="Copies to keep"
              defaultValue={String(settings?.keep ?? 30)}
              type="number"
              min={1}
              max={1000}
            />
          </div>
        )}
        {save.isError && (
          <p role="alert" className="text-destructive">
            {save.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending || storage === undefined}>
            {save.isPending ? "Checking the storage…" : "Check and save"}
          </Button>
          {onCancel && (
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </form>
    </details>
  );
}

function Field({
  id,
  label,
  hint,
  ...input
}: {
  id: string;
  label: string;
  hint?: string | undefined;
} & React.ComponentProps<typeof Input>) {
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block">
        {label}
      </label>
      <Input id={id} name={id} aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
      {hint && (
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </div>
  );
}
