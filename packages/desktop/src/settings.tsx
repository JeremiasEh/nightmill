import type { ProjectView } from "@nightmill/server/api";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { open as chooseFolder } from "@tauri-apps/plugin-dialog";
import { Button } from "@web/components/ui/button.js";
import { Input } from "@web/components/ui/input.js";
import { type ReactNode, useEffect, useState } from "react";
import { type AppState, api, native, reason, type Settings } from "./native.js";

const EDITORS = [
  ["vscode", "Visual Studio Code"],
  ["cursor", "Cursor"],
  ["zed", "Zed"],
  ["xcode", "Xcode"],
  ["intellij", "IntelliJ IDEA"],
  ["terminal", "Terminal"],
  ["finder", "Finder"],
] as const;
const KNOWN = new Set<string>(EDITORS.map(([name]) => name));

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h2 className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

export function SettingsView({
  state,
  onBack,
  onAdd,
  onChanged,
}: {
  state: AppState;
  onBack: () => void;
  onAdd: () => void;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [atLogin, setAtLogin] = useState<boolean | null>(null);
  const [projects, setProjects] = useState<ProjectView[]>([]);
  // Another app than the known ones, by its name.
  const [custom, setCustom] = useState(() => !KNOWN.has(state.settings.editor));
  const [other, setOther] = useState(() =>
    KNOWN.has(state.settings.editor) ? "" : state.settings.editor,
  );
  const settings = state.settings;

  useEffect(() => {
    isEnabled()
      .then(setAtLogin)
      .catch(() => setAtLogin(null));
  }, []);
  useEffect(() => {
    if (!state.current) return;
    api<{ projects: ProjectView[] }>("GET", "/projects")
      .then(({ projects }) => setProjects(projects))
      .catch(() => setProjects([]));
  }, [state.current]);

  const attempt = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      onChanged();
    } catch (error) {
      setError(reason(error));
    }
  };
  const save = (change: Partial<Settings>) =>
    attempt(() => native.saveSettings({ ...settings, ...change }));
  const choose = (project: string) =>
    attempt(async () => {
      await native.holdPanel(true);
      try {
        const folder = await chooseFolder({
          directory: true,
          title: `Where is ${project} checked out on this Mac?`,
        });
        if (typeof folder === "string") await native.setCheckout(project, folder);
      } finally {
        await native.holdPanel(false);
      }
    });

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button variant="ghost" onClick={onBack} aria-label="Back">
          ←
        </Button>
        <h1 className="font-semibold text-sm">Settings</h1>
      </header>
      <main className="flex-1 space-y-5 overflow-y-auto p-3">
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <Group title="nightmill">
          <ul className="space-y-2">
            {state.instances.map((instance) => (
              <li key={instance.url} className="rounded-md border p-2 text-sm">
                <div className="truncate font-medium">{instance.url}</div>
                <div className="text-muted-foreground text-xs">{instance.email}</div>
                <div className="mt-1 flex gap-2">
                  {instance.url !== state.current && (
                    <Button
                      variant="outline"
                      onClick={() => attempt(() => native.switchTo(instance.url))}
                    >
                      Use
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    onClick={() => attempt(() => native.signOut(instance.url))}
                  >
                    Sign out
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <Button variant="outline" onClick={onAdd}>
            Add a nightmill…
          </Button>
        </Group>
        <Group title="This Mac">
          <Check
            label="Notify me when something waits for me"
            checked={settings.notifications}
            onChange={(notifications) => save({ notifications })}
          />
          {atLogin !== null && (
            <Check
              label="Open at login"
              checked={atLogin}
              onChange={(on) =>
                attempt(async () => {
                  await (on ? enable() : disable());
                  setAtLogin(await isEnabled());
                })
              }
            />
          )}
          <Check
            label="Open the web interface in the browser, not in a window of the app"
            checked={settings.webInBrowser}
            onChange={(webInBrowser) => save({ webInBrowser })}
          />
          <Check
            label="Tell me when a newer app is out (asks GitHub once a day)"
            checked={settings.checkUpdates}
            onChange={(checkUpdates) => save({ checkUpdates })}
          />
        </Group>
        <Group title="Taking over">
          <label className="block space-y-1 text-sm" htmlFor="editor">
            <span className="block">Open checkouts in</span>
            <select
              id="editor"
              className="w-full rounded-md border bg-card px-2 py-1"
              value={custom ? "other" : settings.editor}
              onChange={(event) => {
                const editor = event.target.value;
                setCustom(editor === "other");
                if (editor !== "other") void save({ editor });
              }}
            >
              {EDITORS.map(([name, title]) => (
                <option key={name} value={name}>
                  {title}
                </option>
              ))}
              <option value="other">Another app…</option>
            </select>
          </label>
          {custom ? (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void save({ editor: other.trim() });
              }}
            >
              <Input
                aria-label="Name of the app"
                placeholder="Sublime Text"
                value={other}
                onChange={(event) => setOther(event.target.value)}
              />
              <Button type="submit" variant="outline" disabled={other.trim() === ""}>
                Use
              </Button>
            </form>
          ) : null}
          {projects.length > 0 && (
            <ul className="space-y-1 text-sm">
              {projects.map((project) => {
                const folder = settings.checkouts[`${state.current} ${project.slug}`];
                return (
                  <li key={project.slug} className="flex items-center justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block font-medium">{project.slug}</span>
                      <span className="block truncate text-muted-foreground text-xs">
                        {folder ?? "no checkout chosen"}
                      </span>
                    </span>
                    <span className="flex shrink-0 gap-1">
                      <Button
                        variant="outline"
                        aria-label={`Choose the checkout of ${project.slug}`}
                        onClick={() => choose(project.slug)}
                      >
                        {folder ? "Change" : "Choose…"}
                      </Button>
                      {folder && (
                        <Button
                          variant="ghost"
                          aria-label={`Forget the checkout of ${project.slug}`}
                          onClick={() => attempt(() => native.setCheckout(project.slug, null))}
                        >
                          Forget
                        </Button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Group>
      </main>
      <footer className="flex items-center justify-between border-t px-3 py-2 text-muted-foreground text-xs">
        <span>nightmill app {state.version}</span>
        <Button variant="ghost" onClick={native.quit}>
          Quit
        </Button>
      </footer>
    </div>
  );
}
