/** A queue with one reader: values pushed before reading are kept. */
export class Channel<T> {
  readonly #values: T[] = [];
  #waiting: ((result: IteratorResult<T>) => void) | undefined;
  #closed = false;
  #taken = false;

  push(value: T): void {
    if (this.#closed) throw new Error("channel is closed");
    const waiting = this.#waiting;
    if (waiting) {
      this.#waiting = undefined;
      waiting({ value, done: false });
    } else {
      this.#values.push(value);
    }
  }

  close(): void {
    this.#closed = true;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.({ value: undefined, done: true });
  }

  /** Can be called once. */
  read(): AsyncIterable<T> {
    if (this.#taken) throw new Error("events can be read only once");
    this.#taken = true;
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const value = this.#values.shift();
          if (value !== undefined) return Promise.resolve({ value, done: false });
          if (this.#closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            this.#waiting = resolve;
          });
        },
      }),
    };
  }
}
