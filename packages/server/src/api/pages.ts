import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  // THIRD-PARTY-NOTICES.txt: the licences of what the bundle contains.
  ".txt": "text/plain; charset=utf-8",
};

/** Only nightmill's own files: no inline scripts, nothing from or to other hosts. */
const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  // So that it can be added to a phone's home screen, and get push messages.
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

interface Page {
  type: string;
  content: Buffer;
}
/** The web interface's files by their path in the address, such as `/index.html`. */
export type Pages = ReadonlyMap<string, Page>;

/**
 * Reads all files at once. Requests then never reach the file system, so no
 * address can lead out of the directory. Undefined if nothing was built.
 */
export async function readPages(directory: string): Promise<Pages | undefined> {
  const pages = new Map<string, Page>();
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    (error: { code?: string }) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const type = TYPES[path.extname(file)];
    if (type === undefined) throw new Error(`unexpected file in the web interface: ${file}`);
    const url = `/${path.relative(directory, file).split(path.sep).join("/")}`;
    pages.set(url, { type, content: await readFile(file) });
  }
  return pages.has("/index.html") ? pages : undefined;
}

/**
 * Serves the web interface. The files are public, like the source code they
 * are built from; everything worth protecting comes from the API.
 */
export function servePages(app: FastifyInstance, pages: Pages): void {
  const index = pages.get("/index.html");
  if (index === undefined) throw new Error("the web interface has no index.html");
  const send = (reply: FastifyReply, { type, content }: Page, cache: string) =>
    reply
      .headers({
        "content-type": type,
        "content-security-policy": POLICY,
        "cache-control": cache,
      })
      .send(content);
  const open = { config: { public: true } };

  for (const [url, page] of pages) {
    // The names in `assets` contain a hash of the content.
    const cache = url.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    app.get(url, open, async (_, reply) => send(reply, page, cache));
  }
  app.get("/assets/*", open, async (_, reply) => reply.code(404).send({ error: "not found" }));
  // The interface has addresses of its own, such as `/tickets/<id>`, and reads them itself.
  app.get("/*", open, async (_, reply) => send(reply, index, "no-cache"));
}
