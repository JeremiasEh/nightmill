import type { RunnerEvent } from "@nightmill/sdk";
import type { EventEnvelope } from "./protocol.js";

/**
 * The events of one run, kept so that a client can read them again after a
 * lost connection or a restart of the control plane. Output beyond `maxBytes`
 * is dropped with one notice; the `end` event is always kept.
 */
export class RunLog {
  readonly #events: EventEnvelope[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #maxBytes: number;
  #bytes = 0;
  #dropped = 0;
  #ended = false;
  endedAt: number | undefined;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  get ended(): boolean {
    return this.#ended;
  }

  get lastSeq(): number {
    return this.#events.length;
  }

  push(event: RunnerEvent): void {
    if (this.#ended) return;
    if (event.type === "output") {
      const size = Buffer.byteLength(event.line);
      if (this.#bytes + size > this.#maxBytes) {
        this.#dropped++;
        return;
      }
      this.#bytes += size;
    } else {
      if (this.#dropped > 0) {
        this.#append({
          type: "output",
          stream: "stderr",
          line: `[nightmill] ${this.#dropped} output line(s) dropped: the run's log is full`,
        });
      }
      this.#ended = true;
      this.endedAt = Date.now();
    }
    this.#append(event);
  }

  #append(event: RunnerEvent): void {
    this.#events.push({ seq: this.#events.length + 1, event });
    for (const listener of this.#listeners) listener();
  }

  /** Events after `after`, live until the end. Ends early when `signal` aborts. */
  async *read(after: number, signal?: AbortSignal): AsyncGenerator<EventEnvelope> {
    let next = Math.max(0, after);
    while (!signal?.aborted) {
      while (next < this.#events.length) {
        yield this.#events[next++] as EventEnvelope;
      }
      if (this.#ended) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.#listeners.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.#listeners.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }
}
