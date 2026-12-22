import type { RelaySink } from "../pipe/pipe-relay.types.ts";

/*
 * What goes to a program, written in order. Asking for a write never waits for the ones before it, so a program that
 * wants its output read first is not waited for by whoever reads it.
 */

/** A program that lets this much pile up reads its input no more. */
const MAX_WAITING_BYTES = 67_108_864;

/** A line that goes in piece by piece. What is written meanwhile waits for its end. */
interface OpenLine {
  write(bytes: Uint8Array): Promise<void>;
  end(): void;
}

class ProgramWriter {
  readonly #input: RelaySink;
  readonly #encoder = new TextEncoder();
  #waiting = 0;
  /** Why no more is taken: a write failed, or too much waits. What was taken before still goes in when it can. */
  #refusal: Error | undefined;
  #failure: Error | undefined;
  #tail: Promise<void> = Promise.resolve();
  constructor(input: RelaySink) {
    this.#input = input;
  }

  get isBroken(): boolean {
    return this.#refusal !== undefined;
  }

  /** Settles once all that was asked for so far is written, or cannot be. */
  get flushed(): Promise<void> {
    return this.#tail;
  }

  writeLines(lines: readonly string[]): Promise<void> {
    if (lines.length === 0) {
      return Promise.resolve();
    }
    return this.write(this.#encoder.encode(lines.join("")));
  }

  /** Settles once the program's pipe has taken it all, or fails when it will not. */
  write(bytes: Uint8Array): Promise<void> {
    if (this.#refusal === undefined && this.#waiting + bytes.byteLength > MAX_WAITING_BYTES) {
      this.#refusal = new Error("the program does not read its input");
    }
    if (this.#refusal !== undefined) {
      return Promise.reject(this.#refusal);
    }
    this.#waiting += bytes.byteLength;
    const written = this.#tail.then(() => this.#put(bytes));
    this.#follow(written, bytes.byteLength);
    return written;
  }

  openLine(): OpenLine {
    const turn = Promise.withResolvers<void>();
    const over = Promise.withResolvers<void>();
    this.#tail = this.#tail.then(() => {
      turn.resolve();
      return over.promise;
    });
    return {
      write: (bytes: Uint8Array): Promise<void> => turn.promise.then(() => this.#put(bytes)),
      end: over.resolve,
    };
  }

  /** Ends the program's input after all that was written. One that closed it itself has nothing left to end. */
  async end(): Promise<void> {
    await this.#tail;
    if (this.#failure === undefined) {
      await this.#input.end();
    }
  }

  #follow(written: Promise<void>, byteLength: number): void {
    const settle = (): void => {
      this.#waiting -= byteLength;
    };
    this.#tail = written.then(settle, settle);
  }

  async #put(bytes: Uint8Array): Promise<void> {
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
    try {
      await this.#input.write(bytes);
    } catch (error: unknown) {
      this.#failure = new Error("the program reads no more input", { cause: error });
      this.#refusal = this.#failure;
      throw this.#failure;
    }
  }
}

export type { OpenLine };
export { ProgramWriter };
