import type { RelaySink } from "../pipe/pipe-relay.types.ts";

/*
 * What an adapter wants the program to read, written in order. Asking for a write never waits for the ones before it,
 * so a program that wants its output read first is not waited for by whoever reads it.
 */

/** A program that lets this much pile up reads its input no more. */
const MAX_WAITING_BYTES = 67_108_864;

class ProgramWriter {
  readonly #input: RelaySink;
  readonly #encoder = new TextEncoder();
  #waiting = 0;
  /** Why a write failed. */
  #broken: unknown;
  #tail: Promise<void> = Promise.resolve();
  constructor(input: RelaySink) {
    this.#input = input;
  }

  writeLines(lines: readonly string[]): Promise<void> {
    if (lines.length === 0) {
      return Promise.resolve();
    }
    return this.write(this.#encoder.encode(lines.join("")));
  }

  /** Whether a write failed, after which none can follow it. */
  get isBroken(): boolean {
    return this.#broken !== undefined;
  }

  /** Settles once the program's pipe has taken it all, or fails when it will not. */
  write(bytes: Uint8Array): Promise<void> {
    if (this.#waiting + bytes.byteLength > MAX_WAITING_BYTES) {
      this.#broken ??= new Error("the program does not read its input");
    }
    this.#waiting += bytes.byteLength;
    const written = this.#tail.then(async () => {
      if (this.#broken !== undefined) {
        throw this.#broken;
      }
      await this.#input.write(bytes);
      this.#waiting -= bytes.byteLength;
    });
    this.#tail = written.catch((error: unknown) => {
      this.#broken ??= error;
    });
    return written;
  }

  /** Ends the program's input after all that was written. Whoever wrote what failed has been told. */
  async end(): Promise<void> {
    await this.#tail;
    await this.#input.end();
  }
}

export { ProgramWriter };
