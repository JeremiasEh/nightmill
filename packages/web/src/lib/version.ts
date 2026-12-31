/** Set by the build (`vite.config.ts`): the version the web interface was built as. */
declare const __NIGHTMILL_WEB_VERSION__: string | undefined;

declare global {
  interface Window {
    /** Set by nightmill's Mac app: its own version. */
    nightmillAppVersion?: string;
  }
}

/** The web interface's version; `dev` outside a release build. */
export const WEB_VERSION =
  typeof __NIGHTMILL_WEB_VERSION__ === "string" ? __NIGHTMILL_WEB_VERSION__ : "dev";

/** The versions the account menu shows, in plain words. */
export function versionsOf(server: string | undefined): {
  server: string | undefined;
  /** Only when it differs from the server's: the page is older (or newer) than the server. */
  web: string | undefined;
  app: string | undefined;
} {
  const app = window.nightmillAppVersion;
  return {
    server,
    web: server !== undefined && server !== WEB_VERSION ? WEB_VERSION : undefined,
    app: typeof app === "string" && app !== "0.0.0" ? app : undefined,
  };
}
