/**
 * What the panel asks of the app's native side. Requests to nightmill go
 * through it too: the token stays there and in the Keychain.
 */
import type { StopView, TicketView } from "@nightmill/server/api";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Instance {
  url: string;
  email: string;
}

export interface Settings {
  notifications: boolean;
  editor: string;
  webInBrowser: boolean;
  checkUpdates: boolean;
  pollSeconds: number;
  /** The local checkout of each project, by `<instance> <project>`. */
  checkouts: Record<string, string>;
}

/** The latest answer of the current instance. */
export interface Snapshot {
  instance: string | null;
  /** At a gate or with a question, for you. */
  waiting: TicketView[];
  /** Taken over by a developer. */
  taken: TicketView[];
  running: TicketView[];
  stops: StopView[];
  error: string | null;
  at: number;
}

export interface AppState {
  version: string;
  current: string | null;
  instances: Instance[];
  settings: Settings;
  snapshot: Snapshot;
}

export interface SignIn {
  id: string;
  url: string;
  code: string;
  confirm: string;
  expiresIn: number;
  /** Confirmed in the app's window, which then stays logged in; else in the browser. */
  inApp: boolean;
}

export interface Update {
  version: string;
  /** The release, for its notes, or to download it by hand. */
  url: string;
  /** Whether the app installs it itself: signed with the updater's key. */
  installable: boolean;
}

/** nightmill's answer: a status and its JSON. */
export interface Answer<T> {
  status: number;
  body: T;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A request to the current instance; an answer other than 2xx throws. */
export async function api<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const answer = await invoke<Answer<T | { error?: string }>>("request", {
    method,
    path,
    body: body ?? null,
  });
  if (answer.status < 200 || answer.status > 299) {
    const error = (answer.body as { error?: string } | null)?.error;
    throw new ApiError(error ?? `nightmill answered ${answer.status}`, answer.status);
  }
  return answer.body as T;
}

export const native = {
  state: () => invoke<AppState>("state"),
  signInStart: (url: string) => invoke<SignIn>("sign_in_start", { url }),
  signInFinish: (id: string) => invoke<Instance>("sign_in_finish", { id }),
  signInCancel: (id: string) => invoke<void>("sign_in_cancel", { id }),
  /** Shows the confirm page again, where it was shown first. */
  signInShow: (confirm: string) => invoke<boolean>("sign_in_show", { confirm }),
  signOut: (url: string) => invoke<void>("sign_out", { url }),
  switchTo: (url: string) => invoke<void>("use_instance", { url }),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),
  refresh: () => invoke<void>("refresh"),
  holdPanel: (hold: boolean) => invoke<void>("hold_panel", { hold }),
  openWeb: (path: string) => invoke<void>("open_web", { path }),
  openLink: (url: string) => invoke<void>("open_link", { url }),
  setCheckout: (project: string, folder: string | null) =>
    invoke<Settings>("set_checkout", { project, folder }),
  takeOver: (ticket: string, project: string) =>
    invoke<{ branch: string; folder: string; ticket: TicketView }>("take_over", {
      ticket,
      project,
    }),
  giveBack: (ticket: string, project: string, message: string) =>
    invoke<TicketView>("give_back", { ticket, project, message }),
  openCheckout: (project: string) => invoke<void>("open_checkout", { project }),
  checkUpdate: () => invoke<Update | null>("check_update"),
  /** Downloads the update, checks its signature, and restarts into it. */
  installUpdate: () => invoke<void>("install_update"),
  quit: () => invoke<void>("quit"),
};

export const onSnapshot = (handler: (snapshot: Snapshot) => void): Promise<UnlistenFn> =>
  listen<Snapshot>("snapshot", (event) => handler(event.payload));

/** The menu bar's menu asks the panel to show a view, such as `settings`. */
export const onShow = (handler: (view: string) => void): Promise<UnlistenFn> =>
  listen<string>("show", (event) => handler(event.payload));

/** The text of whatever went wrong, as the native side or nightmill said it. */
export const reason = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
