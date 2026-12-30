import type { SettingsVersionView, SettingsView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type FormEvent, useState } from "react";
import { EmergencyStop } from "../components/emergency-stop.js";
import { Message } from "../components/message.js";
import { APPROVERS, NamedLists, NETWORKS } from "../components/named-lists.js";
import { Notifications } from "../components/notifications.js";
import { PageHeader } from "../components/page-header.js";
import { RiskDefaults } from "../components/risk-defaults.js";
import { RunLimits } from "../components/run-limits.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { sessionQuery, settingsQuery, settingsVersionsQuery, storeSettings } from "../lib/api.js";
import { SETTING_DOCS, useDocs } from "../lib/docs.js";
import { formatAge, formatDateTime } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

const SOURCES: Record<SettingsView["sources"][string], string> = {
  file: "nightmill.yaml",
  store: "stored in nightmill",
  default: "default",
};

/** Loaded only here, where settings become YAML and back. */
const loadYaml = () => import("yaml");

/** Every setting, where it comes from, its history, and YAML. For administrators. */
export function SettingsPage() {
  const session = useQuery(sessionQuery).data;
  if (session && session.role !== "admin") {
    return <Message>Only an administrator can see and change the settings.</Message>;
  }
  return <Settings />;
}

function Settings() {
  const current = useQuery(settingsQuery);
  const versions = useQuery(settingsVersionsQuery);
  const [stored, setStored] = useState<number>();

  return (
    <>
      <PageHeader
        title="Settings"
        description="How nightmill runs: sign-in, notifications, runs, risk, backups and more. Every change is a new version you can go back to."
        docs="deployment.md#settings-stored-in-nightmill"
      />
      <p className="-mt-2 mb-6 max-w-3xl text-muted-foreground text-sm">
        Each setting comes from <code>nightmill.yaml</code>, from what is stored in nightmill, or is
        the default. nightmill restarts to apply a change.
      </p>
      <EmergencyStop />
      <Notifications />
      {current.isError && (
        <Message error>Cannot read the settings: {current.error.message}</Message>
      )}
      {stored !== undefined && (
        <p role="status" className="mb-4 text-sm">
          Stored as version {stored}. nightmill restarts to apply it, in a few seconds.
        </p>
      )}
      {current.data && (
        <RunLimits key={current.data.version} view={current.data} onStored={setStored} />
      )}
      {current.data && (
        <>
          <NamedLists kind={NETWORKS} view={current.data} onStored={setStored} />
          <NamedLists kind={APPROVERS} view={current.data} onStored={setStored} />
          <RiskDefaults key={current.data.version} view={current.data} onStored={setStored} />
        </>
      )}
      {current.data && (
        <div className="grid max-w-4xl gap-4 lg:grid-cols-2">
          <Sources view={current.data} />
          <Yaml view={current.data} onStored={setStored} />
          <History
            view={current.data}
            versions={versions.data?.versions ?? []}
            onStored={setStored}
          />
        </div>
      )}
    </>
  );
}

function Sources({ view }: { view: SettingsView }) {
  const docs = useDocs();
  return (
    <Card className="p-4">
      <h2 id="settings-sources" className="mb-2 font-medium">
        Where they come from
      </h2>
      <p className="mb-2 text-muted-foreground text-sm">
        Each name leads to what it sets and why; all of them are in the{" "}
        <a
          href={docs("deployment.md#nightmillyaml")}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          reference of nightmill.yaml
        </a>
        .
      </p>
      {view.locked ? (
        <p className="mb-2 text-sm">
          nightmill.yaml locks the settings: only the file counts, and nothing can be stored here.
        </p>
      ) : (
        view.fromFile && (
          <p className="mb-2 text-sm">
            Configuration as code: what nightmill.yaml sets counts, and is changed there.
          </p>
        )
      )}
      {view.ignored.length > 0 && (
        <p className="mb-2 text-sm text-amber-700 dark:text-amber-400">
          nightmill.yaml also sets {view.ignored.join(", ")}, differently from here. nightmill uses
          what is stored here; remove them from the file.
        </p>
      )}
      <table className="w-full text-sm">
        <tbody>
          {Object.entries(view.sources).map(([key, source]) => (
            <tr key={key} className="border-t">
              <td className="py-1 pr-3 font-mono">
                {SETTING_DOCS[key] ? (
                  <a
                    href={docs(SETTING_DOCS[key])}
                    target="_blank"
                    rel="noreferrer"
                    className="underline decoration-muted-foreground/50 hover:decoration-current"
                    title={`What ${key} sets`}
                  >
                    {key}
                  </a>
                ) : (
                  key
                )}
              </td>
              <td className={source === "default" ? "py-1 text-muted-foreground" : "py-1"}>
                {SOURCES[source]}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/** The change that stores, and what it does to the pages. */
function useStore(onStored: (version: number) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: storeSettings,
    onSuccess: ({ version }) => onStored(version),
    onSettled: () => client.invalidateQueries({ queryKey: settingsQuery.queryKey }),
  });
}

function Yaml({ view, onStored }: { view: SettingsView; onStored: (version: number) => void }) {
  const store = useStore(onStored);
  const docs = useDocs();
  const [file, setFile] = useState<{ name: string; settings: Record<string, unknown> }>();
  const [problem, setProblem] = useState<string>();

  const download = async () => {
    const { stringify } = await loadYaml();
    const text = Object.keys(view.stored).length === 0 ? "{}\n" : stringify(view.stored);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
    link.download = `nightmill-settings-${view.version}.yaml`;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    setFile(undefined);
    setProblem(undefined);
    store.reset();
    if (!chosen) return;
    try {
      const { parse } = await loadYaml();
      const settings: unknown = parse(await chosen.text()) ?? {};
      if (typeof settings !== "object" || Array.isArray(settings)) {
        throw new Error("it must be a mapping of settings, as a download is");
      }
      setFile({ name: chosen.name, settings: settings as Record<string, unknown> });
    } catch (error) {
      setProblem(`${chosen.name} cannot be read: ${(error as Error).message}`);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file) return;
    const comment = String(new FormData(event.currentTarget).get("comment") ?? "");
    store.mutate(
      { base: view.version, settings: file.settings, comment },
      { onSuccess: () => setFile(undefined) },
    );
  };
  const error = problem ?? store.error?.message;

  return (
    <Card className="p-4 text-sm">
      <h2 id="settings-yaml" className="mb-2 font-medium text-base">
        As YAML
      </h2>
      <p className="mb-3 text-muted-foreground">
        The settings stored in nightmill, to keep in Git or to move to another nightmill. A file you
        upload replaces them as a whole, as <code>nightmill config apply</code> does. What can go
        into it, and what for:{" "}
        <a
          href={docs("deployment.md#nightmillyaml")}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          nightmill.yaml
        </a>
        ,{" "}
        <a
          href={docs("deployment.md#settings-stored-in-nightmill")}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          settings stored in nightmill
        </a>
        ; for a project's pipeline,{" "}
        <a href={docs("factory-yaml.md")} target="_blank" rel="noreferrer" className="underline">
          factory.yaml
        </a>
        .
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={download}>
          Download
        </Button>
        {!view.locked && (
          <label className="cursor-pointer rounded-md border bg-card px-3 py-2 hover:bg-muted">
            Upload…
            <input
              type="file"
              accept=".yaml,.yml,application/yaml,text/yaml"
              className="sr-only"
              onChange={choose}
            />
          </label>
        )}
      </div>
      {file && (
        <form onSubmit={submit} className="mt-3 space-y-2">
          <p>
            Store <span className="font-medium">{file.name}</span> as version {view.version + 1}?
          </p>
          <label htmlFor="settings-comment" className="block">
            Why (optional)
          </label>
          <Input id="settings-comment" name="comment" maxLength={500} autoComplete="off" />
          <div className="flex gap-2">
            <Button type="submit" disabled={store.isPending}>
              Store
            </Button>
            <Button variant="ghost" onClick={() => setFile(undefined)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-3 text-destructive">
          {error}
        </p>
      )}
    </Card>
  );
}

/** The top-level keys whose value differs from the version before. */
function changedKeys(version: SettingsVersionView, before: SettingsVersionView | undefined) {
  const keys = new Set([...Object.keys(version.settings), ...Object.keys(before?.settings ?? {})]);
  return [...keys]
    .filter(
      (key) => JSON.stringify(version.settings[key]) !== JSON.stringify(before?.settings[key]),
    )
    .sort();
}

function History({
  view,
  versions,
  onStored,
}: {
  view: SettingsView;
  versions: SettingsVersionView[];
  onStored: (version: number) => void;
}) {
  const now = useNow(60_000);
  const store = useStore(onStored);
  const [back, setBack] = useState<number>();

  return (
    <Card className="p-4 text-sm lg:col-span-2">
      <h2 id="settings-history" className="mb-2 font-medium text-base">
        History
      </h2>
      {versions.length === 0 ? (
        <p className="text-muted-foreground">Nothing is stored in nightmill yet.</p>
      ) : (
        <ol className="space-y-2">
          {versions.map((version, index) => {
            const changed = changedKeys(version, versions[index + 1]);
            return (
              <li key={version.version} className="border-t pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Version {version.version}</span>
                  {version.version === view.version && <Badge tone="success">current</Badge>}
                  <span className="text-muted-foreground" title={formatDateTime(version.createdAt)}>
                    {formatAge(version.createdAt, now)} by {version.author}
                  </span>
                </div>
                {version.comment && <p>{version.comment}</p>}
                <p className="text-muted-foreground">
                  {changed.length === 0 ? "No change" : `Changed: ${changed.join(", ")}`}
                </p>
                {version.version !== view.version &&
                  !view.locked &&
                  (back === version.version ? (
                    <span className="mt-1 inline-flex flex-wrap items-center gap-2">
                      Store version {version.version} again, as version {view.version + 1}?
                      <Button
                        onClick={() =>
                          store.mutate(
                            {
                              base: view.version,
                              settings: version.settings,
                              comment: `Back to version ${version.version}`,
                            },
                            { onSuccess: () => setBack(undefined) },
                          )
                        }
                        disabled={store.isPending}
                      >
                        Go back
                      </Button>
                      <Button variant="ghost" onClick={() => setBack(undefined)}>
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <Button
                      variant="outline"
                      className="mt-1"
                      onClick={() => {
                        store.reset();
                        setBack(version.version);
                      }}
                    >
                      Go back to this version…
                    </Button>
                  ))}
                {back === version.version && store.error && (
                  <p role="alert" className="mt-1 text-destructive">
                    {store.error.message}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
