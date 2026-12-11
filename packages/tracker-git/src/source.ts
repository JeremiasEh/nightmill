import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Where ticket files come from. */
export interface TicketSource {
  /** Names of the `.md` files in the ticket directory. */
  list(): Promise<string[]>;
  /** A file's text, or undefined if it does not exist or is too large. */
  read(name: string): Promise<string | undefined>;
}

/** Regular files of one directory, such as a checkout. For local use and tests. */
export class DirectorySource implements TicketSource {
  constructor(
    readonly directory: string,
    readonly maxBytes: number,
  ) {}

  async list(): Promise<string[]> {
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async read(name: string): Promise<string | undefined> {
    const path = join(this.directory, name);
    try {
      // Regular files only; a symlink could point anywhere.
      const info = await lstat(path);
      if (!info.isFile() || info.size > this.maxBytes) return undefined;
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}

const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/**
 * Files at a ref of a git repository, usually the control plane's bare mirror.
 * Only plumbing that reads objects (`ls-tree`, `cat-file`) runs on it: no
 * checkout, no hooks, no filters from the repository.
 */
export class GitTreeSource implements TicketSource {
  readonly #gitDir: string;
  readonly #ref: string;
  readonly #directory: string;
  readonly #maxBytes: number;

  constructor(options: { gitDir: string; ref: string; directory: string; maxBytes: number }) {
    if (!REF.test(options.ref) || options.ref.includes("..")) {
      throw new Error(`invalid ref ${options.ref}`);
    }
    this.#gitDir = options.gitDir;
    this.#ref = options.ref;
    this.#directory = options.directory.replace(/\/+$/, "");
    this.#maxBytes = options.maxBytes;
  }

  async #git(...args: string[]): Promise<string> {
    const { stdout } = await run("git", [`--git-dir=${this.#gitDir}`, ...args], {
      encoding: "utf8",
      maxBuffer: this.#maxBytes + 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout;
  }

  async list(): Promise<string[]> {
    // `<mode> <type> <object> <size>\t<path>`, NUL-separated.
    let output: string;
    try {
      output = await this.#git("ls-tree", "-z", "--long", `${this.#ref}:${this.#directory}`);
    } catch (error) {
      if (/not a tree object|Not a valid object name/.test(String(error))) return [];
      throw error;
    }
    return output
      .split("\0")
      .filter(Boolean)
      .flatMap((entry) => {
        const [info, path] = entry.split("\t");
        const [mode, type] = info?.split(/\s+/) ?? [];
        // Regular files only: a symlink is a blob too (mode 120000).
        const file = type === "blob" && (mode === "100644" || mode === "100755");
        return file && path?.endsWith(".md") ? [path] : [];
      });
  }

  async read(name: string): Promise<string | undefined> {
    if (name.includes("/") || name.startsWith(".")) return undefined;
    const object = `${this.#ref}:${this.#directory}/${name}`;
    let size: number;
    try {
      size = Number((await this.#git("cat-file", "-s", object)).trim());
    } catch {
      return undefined;
    }
    if (!(size <= this.#maxBytes)) return undefined;
    return this.#git("cat-file", "blob", object);
  }
}
