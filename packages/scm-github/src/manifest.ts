/**
 * Creating nightmill's GitHub App with one click, through GitHub's manifest
 * flow: the browser posts the manifest to GitHub, the person confirms there,
 * and GitHub sends a code back that is exchanged for the app's id and key.
 */

/** What every feature of nightmill needs; tokens still ask only for what each request needs. */
export const APP_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  metadata: "read",
  checks: "read",
  statuses: "write",
  issues: "write",
} as const;

export interface ManifestOptions {
  /** The address people open nightmill at. */
  publicUrl: string;
  /** Suggested; the person can change it on GitHub. */
  name: string;
}

/** The manifest, as GitHub expects it in the form field `manifest`. */
export function appManifest({ publicUrl, name }: ManifestOptions): Record<string, unknown> {
  const at = (path: string) => new URL(path, publicUrl).href;
  return {
    name,
    url: at("/"),
    description: "nightmill turns tickets into reviewed pull requests.",
    public: false,
    redirect_url: at("/api/v1/setup/github/callback"),
    setup_url: at("/setup?github=installed"),
    // nightmill asks GitHub; it receives no webhooks. GitHub requires an address all the same.
    hook_attributes: { url: at("/api/v1/github/events"), active: false },
    default_permissions: APP_PERMISSIONS,
    default_events: [],
  };
}

/** Where the browser posts the manifest: an account's apps, or an organization's. */
export function newAppUrl(options: { host: string; organization?: string; state: string }): string {
  const { host, organization, state } = options;
  const path =
    organization === undefined
      ? "/settings/apps/new"
      : `/organizations/${encodeURIComponent(organization)}/settings/apps/new`;
  const url = new URL(path, `https://${host}`);
  url.searchParams.set("state", state);
  return url.href;
}

export interface CreatedApp {
  id: number;
  slug: string;
  /** The private key. */
  pem: string;
  /** The app's page on GitHub; installing it is at `<htmlUrl>/installations/new`. */
  htmlUrl: string;
  owner: string;
}

/**
 * Exchanges the code GitHub sent back for the new app. The code is the only
 * credential and works once, within an hour.
 */
export async function convertManifest(options: {
  apiUrl: string;
  code: string;
  fetch?: typeof fetch;
}): Promise<CreatedApp> {
  const { apiUrl, code, fetch: request = fetch } = options;
  if (!/^[A-Za-z0-9]+$/.test(code)) throw new Error("GitHub sent no valid code");
  const response = await request(`${apiUrl}/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "nightmill",
    },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  const text = await response.text();
  if (!response.ok) {
    let message = response.statusText || "request failed";
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? message;
    } catch {}
    throw new Error(`GitHub did not create the app: ${message}`);
  }
  const app = JSON.parse(text) as {
    id?: unknown;
    slug?: unknown;
    pem?: unknown;
    html_url?: unknown;
    owner?: { login?: unknown };
  };
  if (
    typeof app.id !== "number" ||
    typeof app.slug !== "string" ||
    typeof app.pem !== "string" ||
    typeof app.html_url !== "string" ||
    !app.html_url.startsWith("https://")
  ) {
    throw new Error("GitHub's answer about the new app is incomplete");
  }
  return {
    id: app.id,
    slug: app.slug,
    pem: app.pem,
    htmlUrl: app.html_url,
    owner: typeof app.owner?.login === "string" ? app.owner.login : "",
  };
}
