/**
 * Just enough of the tar format (POSIX ustar) to move files in and out of
 * containers through the Docker API, without a dependency.
 */

const BLOCK = 512;

export interface TarEntry {
  /** Relative path, `/`-separated. Directories end with `/`. */
  name: string;
  content?: Buffer;
  /** File mode; defaults to 0o644 for files and 0o755 for directories. */
  mode?: number;
  uid?: number;
  gid?: number;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function header(entry: TarEntry, size: number, directory: boolean): Buffer {
  const block = Buffer.alloc(BLOCK);
  let name = entry.name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", name.length - 2);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
    if (cut <= 0 || Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) {
      throw new Error(`path too long for tar: ${entry.name}`);
    }
  }
  block.write(name, 0, 100, "utf8");
  block.write(octal(entry.mode ?? (directory ? 0o755 : 0o644), 8), 100, "ascii");
  block.write(octal(entry.uid ?? 0, 8), 108, "ascii");
  block.write(octal(entry.gid ?? 0, 8), 116, "ascii");
  block.write(octal(size, 12), 124, "ascii");
  block.write(octal(0, 12), 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(directory ? "5" : "0", 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  block.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of block) checksum += byte;
  block.write(octal(checksum, 7), 148, "ascii");
  return block;
}

/** Builds a tar archive. */
export function packTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const directory = entry.name.endsWith("/");
    if (directory && entry.content !== undefined) {
      throw new Error(`directory entry with content: ${entry.name}`);
    }
    const content = entry.content ?? Buffer.alloc(0);
    parts.push(header(entry, content.length, directory));
    if (content.length > 0) {
      parts.push(content, Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function field(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString("utf8");
}

/**
 * Reads the regular files of a tar archive. Only for archives of a known,
 * small shape, such as one file copied out of a container.
 */
export function unpackTar(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + BLOCK <= archive.length) {
    const block = archive.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const name = field(block, 0, 100);
    const prefix = field(block, 345, 155);
    const size = Number.parseInt(field(block, 124, 12).trim() || "0", 8);
    const type = field(block, 156, 1);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid tar header");
    offset += BLOCK;
    if (offset + size > archive.length) throw new Error("truncated tar archive");
    if (type === "0" || type === "") {
      files.set(prefix ? `${prefix}/${name}` : name, archive.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}
