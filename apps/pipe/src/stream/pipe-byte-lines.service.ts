/*
 * The lines of a native client, as the bytes it wrote: a client that already speaks the program's own protocol is not
 * to find its lines written another way, and one of any length goes through.
 */

/** The longest line that is held to be looked at. What a longer one says is not looked at. */
const MAX_HELD_BYTES = 33_554_432;
const LF = 0x0a;
const NOTHING = new Uint8Array(0);

/** A whole line, or the next part of one that is too long to hold. */
interface Piece {
  readonly bytes: Uint8Array;
  readonly isPart: boolean;
  /** Whether its line ends with it. */
  readonly isEnd: boolean;
}

class ByteLines {
  #parts: Uint8Array[] = [];
  #length = 0;
  #isLong: boolean;

  constructor() {
    this.#isLong = false;
  }

  push(chunk: Uint8Array): Piece[] {
    const pieces: Piece[] = [];
    let start = 0;
    for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, start)) {
      this.#hold(chunk.subarray(start, end + 1));
      pieces.push(this.#take(true));
      start = end + 1;
    }
    this.#hold(chunk.subarray(start));
    if (this.#isLong && this.#length > 0) {
      pieces.push(this.#take(false));
    }
    return pieces;
  }

  /** What is left when the client has nothing more to say. */
  rest(): Piece[] {
    if (this.#length === 0 && !this.#isLong) {
      return [];
    }
    return [this.#take(true)];
  }

  #hold(part: Uint8Array): void {
    if (part.byteLength > 0) {
      this.#parts.push(part);
      this.#length += part.byteLength;
      this.#isLong ||= this.#length > MAX_HELD_BYTES;
    }
  }

  #take(isEnd: boolean): Piece {
    let bytes = NOTHING;
    if (this.#parts.length > 0) {
      bytes = new Uint8Array(Bun.concatArrayBuffers(this.#parts));
    }
    const isPart = this.#isLong;
    this.#parts = [];
    this.#length = 0;
    this.#isLong = isPart && !isEnd;
    return { bytes, isPart, isEnd };
  }
}

export type { Piece };
export { ByteLines };
