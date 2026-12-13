/**
 * Where git bundles live between the control plane and the runner. A bundle
 * location is opaque to the runner; it only reads and writes bytes.
 */
import { mkdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export interface BundleStore {
  read(location: string): Promise<Buffer>;
  /** Stores the result of a run and returns its location. */
  write(runId: string, bundle: Buffer): Promise<string>;
  /** Free space where the bundles are, if that can be known. */
  freeBytes?(): Promise<number>;
}

const SCHEME = "file:";

/**
 * Bundles as files under one directory, shared with the control plane through
 * a volume. Locations look like `file:runs/<run id>/result.bundle` and must stay
 * inside the directory.
 */
export class DirectoryBundleStore implements BundleStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  #path(location: string): string {
    if (!location.startsWith(SCHEME)) {
      throw new Error(`unsupported bundle location: expected \`${SCHEME}<relative path>\``);
    }
    const relative = location.slice(SCHEME.length);
    const path = resolve(this.#root, relative);
    if (relative.startsWith("/") || !path.startsWith(this.#root + sep)) {
      throw new Error("bundle location must stay inside the bundle directory");
    }
    return path;
  }

  async read(location: string): Promise<Buffer> {
    return readFile(this.#path(location));
  }

  async write(runId: string, bundle: Buffer): Promise<string> {
    return this.#put(runId, "result.bundle", bundle);
  }

  async freeBytes(): Promise<number> {
    const { bavail, bsize } = await statfs(this.#root);
    return bavail * bsize;
  }

  /** Stores a run's input, for the control plane; returns its location. */
  async writeInput(runId: string, bundle: Buffer): Promise<string> {
    return this.#put(runId, "input.bundle", bundle);
  }

  /** Stores the build context of a run's image, for the control plane; returns its location. */
  async writeContext(runId: string, archive: Buffer): Promise<string> {
    return this.#put(runId, "context.tar", archive);
  }

  /** Removes everything of a run. */
  async remove(runId: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(runId) || runId.startsWith("."))
      throw new Error(`bad run id: ${runId}`);
    await rm(join(this.#root, "runs", runId), { recursive: true, force: true });
  }

  async #put(runId: string, name: string, bundle: Buffer): Promise<string> {
    if (!/^[A-Za-z0-9_.-]+$/.test(runId) || runId.startsWith("."))
      throw new Error(`bad run id: ${runId}`);
    const location = `${SCHEME}runs/${runId}/${name}`;
    const path = this.#path(location);
    await mkdir(join(path, ".."), { recursive: true });
    const temporary = `${path}.partial`;
    await writeFile(temporary, bundle, { flag: "w" });
    await rename(temporary, path);
    return location;
  }
}
