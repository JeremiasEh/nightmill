/**
 * Docker sends container output without a TTY as frames: an 8-byte header
 * (stream type, three zero bytes, big-endian length) and the payload.
 */

export type OutputStream = "stdout" | "stderr";

export interface Chunk {
  stream: OutputStream;
  data: Buffer;
}

/** Splits Docker's multiplexed output into chunks per stream; feed it bytes as they arrive. */
export class Demuxer {
  #buffer: Buffer = Buffer.alloc(0);

  push(bytes: Buffer): Chunk[] {
    this.#buffer = this.#buffer.length === 0 ? bytes : Buffer.concat([this.#buffer, bytes]);
    const chunks: Chunk[] = [];
    while (this.#buffer.length >= 8) {
      const type = this.#buffer[0];
      const length = this.#buffer.readUInt32BE(4);
      if (this.#buffer.length < 8 + length) break;
      const data = this.#buffer.subarray(8, 8 + length);
      this.#buffer = this.#buffer.subarray(8 + length);
      // 0 is stdin, which a container never sends back; treat it like stdout.
      chunks.push({ stream: type === 2 ? "stderr" : "stdout", data });
    }
    return chunks;
  }
}

/**
 * Turns chunks into lines. A line longer than `maxLength` is cut, so a run
 * that prints without newlines cannot exhaust memory.
 */
export class LineSplitter {
  readonly #maxLength: number;
  #pending = "";
  #truncated = false;

  constructor(maxLength: number) {
    this.#maxLength = maxLength;
  }

  push(text: string): string[] {
    const lines: string[] = [];
    let rest = text;
    for (;;) {
      const newline = rest.indexOf("\n");
      if (newline === -1) break;
      lines.push(...this.#take(rest.slice(0, newline), true));
      rest = rest.slice(newline + 1);
    }
    lines.push(...this.#take(rest, false));
    return lines;
  }

  /** The last line, if the output did not end with a newline. */
  end(): string[] {
    if (this.#pending === "" && !this.#truncated) return [];
    const line = this.#pending;
    this.#pending = "";
    const wasTruncated = this.#truncated;
    this.#truncated = false;
    return wasTruncated ? [] : [line];
  }

  #take(piece: string, complete: boolean): string[] {
    const out: string[] = [];
    if (!this.#truncated) {
      this.#pending += piece;
      if (this.#pending.length > this.#maxLength) {
        out.push(`${this.#pending.slice(0, this.#maxLength)} [line truncated]`);
        this.#pending = "";
        this.#truncated = true;
      }
    }
    if (complete) {
      if (!this.#truncated) out.push(this.#pending.replace(/\r$/, ""));
      this.#pending = "";
      this.#truncated = false;
    }
    return out;
  }
}
