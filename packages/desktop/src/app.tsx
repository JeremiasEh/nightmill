import { useCallback, useEffect, useState } from "react";
import { Connect } from "./connect.js";
import { type AppState, native, onShow, onSnapshot, type Update } from "./native.js";
import { Panel } from "./panel.js";
import { SettingsView } from "./settings.js";

const DAY = 24 * 3600 * 1000;

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [view, setView] = useState<"panel" | "settings" | "connect">("panel");
  const [update, setUpdate] = useState<Update | null>(null);
  const reload = useCallback(() => {
    native.state().then(setState, () => setState(null));
  }, []);

  useEffect(() => {
    reload();
    const snapshot = onSnapshot((snapshot) =>
      setState((before) => before && { ...before, snapshot }),
    );
    const show = onShow((name) => setView(name === "settings" ? "settings" : "panel"));
    return () => {
      void snapshot.then((stop) => stop());
      void show.then((stop) => stop());
    };
  }, [reload]);

  const checkUpdates = state?.settings.checkUpdates ?? false;
  useEffect(() => {
    if (!checkUpdates) return setUpdate(null);
    const ask = () => native.checkUpdate().then(setUpdate, () => {});
    void ask();
    const timer = setInterval(ask, DAY);
    return () => clearInterval(timer);
  }, [checkUpdates]);

  if (state === null) return <p className="p-4 text-muted-foreground text-sm">Starting…</p>;
  if (state.instances.length === 0 || view === "connect") {
    return (
      <Connect
        onDone={() => {
          reload();
          setView("panel");
        }}
        {...(state.instances.length > 0 && { onCancel: () => setView("settings") })}
      />
    );
  }
  if (view === "settings") {
    return (
      <SettingsView
        state={state}
        onBack={() => setView("panel")}
        onAdd={() => setView("connect")}
        onChanged={reload}
      />
    );
  }
  return (
    <Panel
      state={state}
      update={update}
      onSettings={() => setView("settings")}
      onChanged={reload}
    />
  );
}
