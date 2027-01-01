import type { Secret } from "@nightmill/sdk";

/**
 * A private package registry, as the operator set it up: npm, PyPI, Maven,
 * NuGet, Go modules or anything else that is read over HTTPS. Runs read it
 * through the proxy, which adds the credential; they never see it, and can
 * only read.
 */
export interface PackageRegistry {
  /** Where it is, such as `https://npm.example.com/` or a path under a server. */
  url: string;
  /** Headers with the credential, read for each request. */
  headers: () => Promise<Record<string, Secret>>;
  /**
   * For one set up in the web interface: the addresses it may connect to,
   * checked for each connection, after the name is looked up.
   */
  allowAddress?: (address: string) => boolean;
}

/** Answers read whole to point their addresses at the proxy: up to this size. */
export const MAX_REWRITTEN = 32 * 1024 * 1024;

/** Whether an answer of this type can hold addresses of packages: JSON, HTML, XML, text. */
export function rewritable(contentType: string | undefined): boolean {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    type === "" ||
    type.startsWith("text/") ||
    type.endsWith("+json") ||
    type.endsWith("+xml") ||
    type === "application/json" ||
    type === "application/xml" ||
    type === "application/xhtml+xml" ||
    type === "application/vnd.pypi.simple.v1+json" ||
    type === "application/vnd.npm.install-v1+json"
  );
}

const withoutSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Points the registry's own addresses in an answer at the proxy, so that a
 * package manager fetches packages (npm's tarballs, pip's files) the same
 * way, with the credential. Also as JSON writes them with `\/`.
 */
export function rewriteAddresses(text: string, upstream: string, local: string): string {
  const from = withoutSlash(upstream);
  const to = withoutSlash(local);
  const escaped = (url: string) => url.replaceAll("/", "\\/");
  return text.replaceAll(from, to).replaceAll(escaped(from), escaped(to));
}

/** A `Location` within the registry, pointed at the proxy; others stay as they are. */
export function rewriteLocation(location: string, upstream: string, local: string): string {
  const from = withoutSlash(upstream);
  if (location === from || location.startsWith(`${from}/`) || location.startsWith(`${from}?`)) {
    return `${withoutSlash(local)}${location.slice(from.length)}`;
  }
  return location;
}
