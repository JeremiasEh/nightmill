const REDACTED = "[redacted]";

/**
 * A credential value that does not leak by accident: it prints as
 * `[redacted]` in strings, JSON and `console.log`. Only `reveal()` returns the
 * value, so every place that uses a credential is easy to find.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (value.length === 0) {
      throw new Error("a secret must not be empty");
    }
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Secret(${REDACTED})`;
  }
}
